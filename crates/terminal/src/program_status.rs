//! OSC 7501 Program Status Protocol parsing and report metadata.
//!
//! Legacy reference: `src/program-status.js`.
use serde_json::{Map, Value, json};

const MAX_PAYLOAD_BYTES: usize = 4086;
const MAX_PENDING_BYTES: usize = 160 * 1024;
const BIDI: &[(u32, u32)] = &[
    (0x200b, 0x200f),
    (0x202a, 0x202e),
    (0x2066, 0x2069),
    (0xfeff, 0xfeff),
];

pub const PROGRAM_STATUS_QUERY_REPLY: &str =
    "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
pub const PROGRAM_STATUS_STATES: [&str; 5] = ["idle", "working", "done", "blocked", "error"];

fn is_control(ch: char) -> bool {
    let code = ch as u32;
    code <= 0x1f || (0x7f..=0x9f).contains(&code)
}

fn has_control(text: &str) -> bool {
    text.chars().any(is_control)
}

fn is_bidi(ch: char) -> bool {
    let code = ch as u32;
    BIDI.iter()
        .any(|&(start, end)| (start..=end).contains(&code))
}

fn valid_child_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn valid_value(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"_.,+/=-".contains(&byte))
}

fn valid_app(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.+-".contains(&byte))
}

fn valid_progress_digits(value: &str) -> bool {
    if value == "0" {
        return true;
    }
    (1..=3).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && !value.starts_with('0')
}

fn decode_base64_text(
    raw: &str,
    max_encoded_bytes: usize,
    max_decoded_bytes: usize,
) -> Option<String> {
    if raw.len() > max_encoded_bytes {
        return None;
    }
    if raw.is_empty() {
        return Some(String::new());
    }
    let bytes = raw.as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut padding = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'=' {
            padding += 1;
            if padding > 2 || index < bytes.len().saturating_sub(2) {
                return None;
            }
        } else if !(byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/')) || padding > 0 {
            return None;
        }
    }
    let mut decoded = Vec::new();
    let mut buffer = 0u32;
    let mut bits = 0u8;
    for byte in bytes {
        if *byte == b'=' {
            break;
        }
        let value = match *byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            decoded.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    if decoded.len() > max_decoded_bytes {
        return None;
    }
    let text = std::str::from_utf8(&decoded).ok()?;
    if has_control(text) {
        return None;
    }
    let cleaned: String = text.chars().filter(|ch| !is_bidi(*ch)).collect();
    Some(cleaned.trim().to_string())
}

pub fn parse_program_status(payload: &str) -> Option<Value> {
    if payload.is_empty() || payload.len() > MAX_PAYLOAD_BYTES || has_control(payload) {
        return None;
    }
    let mut id: Option<String> = None;
    let mut fields = std::collections::HashMap::new();
    for part in payload.split(':') {
        let Some(eq) = part.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let key = part[..eq].trim();
        let value = part[eq + 1..].trim();
        if key.is_empty() {
            continue;
        }
        if key.len() > 16 {
            return None;
        }
        if !key.bytes().all(|byte| byte.is_ascii_lowercase()) {
            continue;
        }
        if key == "id" {
            if value.is_empty() {
                id = None;
                continue;
            }
            if !valid_child_id(value) {
                return None;
            }
            id = Some(value.to_string());
            continue;
        }
        if !valid_value(value) {
            continue;
        }
        fields.insert(key.to_string(), value.to_string());
    }
    let state = fields.get("state")?.as_str();
    if !PROGRAM_STATUS_STATES.contains(&state) && state != "clear" {
        return None;
    }
    if state == "clear" {
        let mut report = Map::new();
        report.insert("type".into(), json!("clear"));
        if let Some(id) = id {
            report.insert("id".into(), json!(id));
        }
        return Some(Value::Object(report));
    }
    let app = fields
        .get("app")
        .filter(|value| valid_app(value))
        .map(|value| value.to_ascii_lowercase());
    let kind = if state == "blocked" {
        fields
            .get("kind")
            .filter(|value| matches!(value.as_str(), "permission" | "question" | "auth"))
            .cloned()
    } else {
        None
    };
    let progress = if matches!(state, "working" | "blocked") {
        fields
            .get("progress")
            .filter(|value| valid_progress_digits(value))
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|value| *value <= 100)
            .map(|value| value as i64)
    } else {
        None
    };
    let title = match fields.get("title") {
        Some(raw) => Some(decode_base64_text(raw, 256, 192)?),
        None => None,
    };
    let message = match fields.get("msg") {
        Some(raw) => Some(decode_base64_text(raw, 2732, 2048)?),
        None => None,
    };
    let mut hints = Map::new();
    for key in ["context", "quota"] {
        if let Some(value) = fields
            .get(key)
            .filter(|value| valid_progress_digits(value))
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|value| *value <= 100)
        {
            hints.insert(key.into(), json!(value));
        }
    }
    if let Some(raw_file) = fields.get("file") {
        let file = decode_base64_text(raw_file, 684, 512)?.replace('\\', "/");
        if !file.is_empty()
            && !file.contains(':')
            && file
                .split('/')
                .all(|part| !part.is_empty() && part != "." && part != "..")
        {
            hints.insert("file".into(), json!(file));
        }
    }
    let mut report = Map::new();
    if id.is_none() && !hints.is_empty() {
        report.insert("hints".into(), Value::Object(hints));
    }
    report.insert("type".into(), json!("report"));
    if let Some(id) = id {
        report.insert("id".into(), json!(id));
    }
    report.insert("state".into(), json!(state));
    match app {
        Some(value) => report.insert("app".into(), json!(value)),
        None => report.insert("app".into(), Value::Null),
    };
    match kind {
        Some(value) => report.insert("kind".into(), json!(value)),
        None => report.insert("kind".into(), Value::Null),
    };
    match progress {
        Some(value) => report.insert("progress".into(), json!(value)),
        None => report.insert("progress".into(), Value::Null),
    };
    match title {
        Some(value) if !value.is_empty() => report.insert("title".into(), json!(value)),
        _ => report.insert("title".into(), Value::Null),
    };
    match message {
        Some(value) if !value.is_empty() => report.insert("message".into(), json!(value)),
        _ => report.insert("message".into(), Value::Null),
    };
    Some(Value::Object(report))
}

#[derive(Clone, Debug)]
pub enum ProgramStatusOp {
    Report(Value),
    Prompt,
}

#[derive(Default)]
pub struct ProgramStatusEvents {
    pub reports: Vec<Value>,
    pub queries: usize,
    pub ops: Vec<ProgramStatusOp>,
}

#[derive(Default)]
pub struct ProgramStatusScanner {
    pending: String,
}

impl ProgramStatusScanner {
    pub fn push(&mut self, chunk: &str) -> ProgramStatusEvents {
        let mut events = ProgramStatusEvents::default();
        if chunk.is_empty() {
            return events;
        }
        let mut buf = std::mem::take(&mut self.pending);
        buf.push_str(chunk);
        let bytes = buf.as_bytes();
        let mut cursor = 0usize;
        while cursor < bytes.len() {
            let Some(offset) = buf[cursor..].find("\x1b]") else {
                if buf.ends_with('\x1b') {
                    self.pending.push('\x1b');
                }
                break;
            };
            let start = cursor + offset;
            let mut end = None;
            let mut term_len = 0usize;
            let mut index = start + 2;
            while index < bytes.len() {
                if bytes[index] == 0x07 {
                    end = Some(index);
                    term_len = 1;
                    break;
                }
                if bytes[index] == 0x1b && bytes.get(index + 1) == Some(&b'\\') {
                    end = Some(index);
                    term_len = 2;
                    break;
                }
                index += 1;
            }
            let Some(end) = end else {
                let rest = &buf[start..];
                if rest.len() <= MAX_PENDING_BYTES {
                    self.pending.push_str(rest);
                }
                break;
            };
            let payload = &buf[start + 2..end];
            if let Some(rest) = payload.strip_prefix("7501;") {
                if rest.trim() == "?" {
                    events.queries += 1;
                } else if let Some(report) = parse_program_status(rest) {
                    events.ops.push(ProgramStatusOp::Report(report.clone()));
                    events.reports.push(report);
                }
            } else if prompt_mark(payload) {
                events.ops.push(ProgramStatusOp::Prompt);
            }
            cursor = end + term_len;
        }
        events
    }
}

fn prompt_mark(payload: &str) -> bool {
    let rest = if let Some(rest) = payload.strip_prefix("133;") {
        rest
    } else if let Some(rest) = payload.strip_prefix("633;") {
        rest
    } else {
        return false;
    };
    rest.split(';')
        .next()
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("A"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(text: &str) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut output = String::new();
        for chunk in text.as_bytes().chunks(3) {
            let value = ((chunk[0] as u32) << 16)
                | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
                | (*chunk.get(2).unwrap_or(&0) as u32);
            output.push(TABLE[((value >> 18) & 63) as usize] as char);
            output.push(TABLE[((value >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                output.push(TABLE[((value >> 6) & 63) as usize] as char);
            } else {
                output.push('=');
            }
            if chunk.len() > 2 {
                output.push(TABLE[(value & 63) as usize] as char);
            } else {
                output.push('=');
            }
        }
        output
    }

    #[test]
    fn parses_root_reports_and_clear_records() {
        assert_eq!(
            parse_program_status("state=working:app=claude-code:progress=42"),
            Some(json!({
                "type":"report","state":"working","app":"claude-code",
                "kind":null,"progress":42,"title":null,"message":null
            }))
        );
        assert_eq!(
            parse_program_status(&format!(
                "state=blocked:kind=permission:app=deploy:msg={}:title={}",
                b64("Approve?"),
                b64("Deploy")
            )),
            Some(json!({
                "type":"report","state":"blocked","app":"deploy",
                "kind":"permission","progress":null,"title":"Deploy","message":"Approve?"
            }))
        );
        assert_eq!(
            parse_program_status("state=clear"),
            Some(json!({"type":"clear"}))
        );
        assert_eq!(
            parse_program_status("id=:state=working"),
            Some(json!({
                "type":"report","state":"working","app":null,
                "kind":null,"progress":null,"title":null,"message":null
            }))
        );
    }

    #[test]
    fn rejects_invalid_reports_and_keeps_safe_hints() {
        for payload in [
            "",
            "app=claude",
            "state=busy",
            "state=working:id=../root",
            "state=working:id=bad id",
            "state=working:id=-child",
            "state=working:msg=A",
            &format!("state=working:msg={}", b64("bad\nline")),
            &format!("state=working:msg={}", b64(&"x".repeat(2049))),
            &format!("state=working:title={}", b64(&"x".repeat(193))),
        ] {
            assert_eq!(parse_program_status(payload), None, "{payload}");
        }
        let report = parse_program_status(&format!(
            "state=blocked:kind=question:progress=150:app=bad/value:context=40:quota=101:file={}",
            b64("src/a.rs")
        ))
        .unwrap();
        assert_eq!(report["kind"], "question");
        assert_eq!(report["progress"], Value::Null);
        assert_eq!(report["app"], Value::Null);
        assert_eq!(report["hints"], json!({"context":40,"file":"src/a.rs"}));
        let bidi = parse_program_status(&format!("state=done:msg={}", b64("ok\u{202e}"))).unwrap();
        assert_eq!(bidi["message"], "ok");
    }

    #[test]
    fn scanner_splits_reports_queries_and_child_ids_across_chunks() {
        let mut scanner = ProgramStatusScanner::default();
        let first = scanner.push("x\x1b]7501;state=wor");
        assert!(first.reports.is_empty());
        assert_eq!(first.queries, 0);
        let second = scanner.push("king:app=claude\x07");
        assert_eq!(second.reports.len(), 1);
        assert_eq!(second.reports[0]["state"], "working");
        let third = scanner.push("\x1b]7501;?\x07\x1b]7501;state=clear\x1b\\");
        assert_eq!(third.queries, 1);
        assert_eq!(third.reports, vec![json!({"type":"clear"})]);
        let mixed = scanner.push(
            "\x1b]7501;state=working\x07\x1b]133;A\x07\x1b]633;B\x07\x1b]7501;state=done\x1b\\",
        );
        assert_eq!(mixed.reports.len(), 2);
        let kinds: Vec<&str> = mixed
            .ops
            .iter()
            .map(|op| match op {
                ProgramStatusOp::Report(_) => "report",
                ProgramStatusOp::Prompt => "prompt",
            })
            .collect();
        assert_eq!(kinds, vec!["report", "prompt", "report"]);
        assert_eq!(
            PROGRAM_STATUS_QUERY_REPLY,
            "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"
        );
    }
}
