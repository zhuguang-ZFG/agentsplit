//! Test-impact selection and bounded failure diagnosis.
use crate::{code_index::CodeIndex, display_path};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, sync::LazyLock};

static TEST_DIR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(^|/)(?:tests?|__tests__|spec)/").unwrap());
static TEST_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:\.test|\.spec)\.[A-Za-z0-9]+$|(?:^|/)test_[^/]+\.py$|_test\.(?:go|py|rb|rs)$",
    )
    .unwrap()
});
static EXT_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[A-Za-z0-9]+$").unwrap());
static BASE_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:\.test|\.spec)?\.[A-Za-z0-9]+$").unwrap());
static STACK_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let ext =
        "(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|rb|php|swift|vue|svelte)";
    [
        format!(r"(?:^|[\s(])(file://[^\s()]+?\.{ext}):(\d+)(?::(\d+))?"),
        format!(
            r"(?:^|[\s(])((?:[A-Za-z]:[\\/][^()\n]+?\.{ext})|(?:/[^()\n]+?\.{ext})):(\d+)(?::(\d+))?"
        ),
        format!(r"(?:^|[\s(])([^\s():]+\.{ext}):(\d+)(?::(\d+))?"),
        format!(r#"File\s+"([^"]+\.{ext})",\s+line\s+(\d+)"#),
    ]
    .iter()
    .map(|pattern| {
        RegexBuilder::new(pattern)
            .case_insensitive(true)
            .build()
            .expect("stack pattern")
    })
    .collect()
});
static FAILED_TEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:FAILED|FAIL)\s+([^\s]+::[^\s]+|[^\s]+\.(?:test|spec)\.[A-Za-z0-9]+)").unwrap()
});

fn posix_normalize(input: &str) -> String {
    let trailing = input.ends_with('/');
    let mut parts = Vec::new();
    for part in input.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        parts.push(part);
    }
    let mut output = if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    };
    if trailing && output != "." && !output.ends_with('/') {
        output.push('/');
    }
    output
}

fn normalize_rel(value: &str) -> Option<String> {
    let replaced = value.replace('\\', "/");
    let text = replaced.strip_prefix("./").unwrap_or(&replaced);
    let bytes = text.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if text.is_empty() || text.starts_with('/') || drive || text.split('/').any(|part| part == "..")
    {
        return None;
    }
    Some(posix_normalize(text))
}

pub fn normalize_files(input: &[String]) -> Vec<String> {
    input
        .iter()
        .filter_map(|value| normalize_rel(value))
        .collect()
}

pub fn is_test_file(file: &str) -> bool {
    let rel = file.replace('\\', "/");
    TEST_DIR.is_match(&rel) || TEST_FILE.is_match(&rel)
}

fn add_unique(values: &mut Vec<String>, seen: &mut HashSet<String>, value: String) {
    if seen.insert(value.clone()) {
        values.push(value);
    }
}

fn base_tokens(file: &str) -> Vec<String> {
    let rel = file.replace('\\', "/");
    let without_ext = EXT_END.replace(&rel, "").into_owned();
    let basename = rel.rsplit('/').next().unwrap_or(&rel);
    let base = BASE_SUFFIX.replace(basename, "").to_lowercase();
    let mut tokens = Vec::new();
    let mut seen = HashSet::new();
    add_unique(&mut tokens, &mut seen, base);
    for token in without_ext.to_lowercase().split(['/', '.', '_', '-']) {
        if token.chars().count() >= 3
            && ![
                "src", "lib", "index", "test", "tests", "spec", "main", "app",
            ]
            .contains(&token)
        {
            add_unique(&mut tokens, &mut seen, token.to_string());
        }
    }
    tokens
}

pub fn related_tests(index: &CodeIndex, changed_input: &[String], max_tests: usize) -> Value {
    let changed = normalize_files(changed_input);
    if changed.is_empty() {
        return json!({
            "root": display_path(index.root()),
            "changedFiles": [],
            "tests": [],
            "reason": "no-changed-files",
        });
    }
    let changed_set: HashSet<String> = changed.iter().cloned().collect();
    let mut direct = Vec::new();
    let mut direct_set = HashSet::new();
    for file in &changed {
        for dependent in index.dependents(file) {
            if !changed_set.contains(dependent) {
                add_unique(&mut direct, &mut direct_set, dependent.to_string());
            }
        }
    }
    let mut tokens = Vec::new();
    let mut token_set = HashSet::new();
    for file in &changed {
        for token in base_tokens(file) {
            add_unique(&mut tokens, &mut token_set, token);
        }
    }
    struct Candidate {
        score: i64,
        file: String,
        reason: String,
    }
    let mut candidates = Vec::new();
    let mut test_file_count = 0usize;
    for (rel, imports) in index.files() {
        if !is_test_file(rel) {
            continue;
        }
        test_file_count += 1;
        let mut score = 0i64;
        let mut reason = String::new();
        if changed_set.contains(rel) {
            score = 100;
            reason = "test file changed".into();
        } else {
            let imported_changed: Vec<&str> = imports
                .iter()
                .map(String::as_str)
                .filter(|dependency| changed_set.contains(*dependency))
                .collect();
            let imported_dependent: Vec<&str> = imports
                .iter()
                .map(String::as_str)
                .filter(|dependency| direct_set.contains(*dependency))
                .collect();
            let overlap: Vec<String> = base_tokens(rel)
                .into_iter()
                .filter(|token| token_set.contains(token))
                .collect();
            if !imported_changed.is_empty() {
                score = 90;
                reason = format!("imports changed file {}", imported_changed.join(", "));
            } else if !imported_dependent.is_empty() {
                score = 60;
                reason = format!("imports direct dependent {}", imported_dependent.join(", "));
            } else if !overlap.is_empty() {
                score = 20 + overlap.len() as i64 * 10;
                reason = format!("name matches {}", overlap.join(", "));
            }
        }
        if score > 0 {
            candidates.push(Candidate {
                score,
                file: rel.to_string(),
                reason,
            });
        }
    }
    candidates.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.file.cmp(&b.file)));
    let cap = if max_tests == 0 {
        25
    } else {
        max_tests.clamp(1, 100)
    };
    let truncated = candidates.len() > cap;
    let tests: Vec<Value> = candidates
        .into_iter()
        .take(cap)
        .map(|candidate| {
            json!({"file": candidate.file, "score": candidate.score, "reason": candidate.reason})
        })
        .collect();
    json!({
        "root": display_path(index.root()),
        "changedFiles": changed,
        "tests": tests,
        "truncated": truncated,
        "testFileCount": test_file_count,
    })
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
fn decode_uri_component(input: &str) -> Option<String> {
    const RESERVED: &[u8] = b";/?:@&=+$,#";
    let bytes = input.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1])?;
            let low = hex_value(bytes[index + 2])?;
            let value = (high << 4) | low;
            if RESERVED.contains(&value) {
                output.extend_from_slice(&bytes[index..index + 3]);
            } else {
                output.push(value);
            }
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

fn normalize_frame_path(raw: &str) -> String {
    let mut file = raw.to_string();
    if file.len() >= 7 && file[..7].eq_ignore_ascii_case("file://") {
        file = file[7..].to_string();
        let bytes = file.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            file = file[1..].to_string();
        }
        if let Some(decoded) = decode_uri_component(&file) {
            file = decoded;
        }
    }
    file.replace('\\', "/")
}

fn absolute_parts(path: &str) -> (String, Vec<String>) {
    let normalized = path.replace('\\', "/");
    let without_unc = normalized.strip_prefix("//?/").unwrap_or(&normalized);
    let bytes = without_unc.as_bytes();
    let (prefix, rest) = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (without_unc[..2].to_string(), &without_unc[2..])
    } else if without_unc.starts_with('/') {
        ("/".to_string(), without_unc)
    } else {
        (String::new(), without_unc)
    };
    let mut parts = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(value.to_string()),
        }
    }
    (prefix, parts)
}

fn relative_to_root(root: &Path, raw_file: &str) -> Option<String> {
    let (root_prefix, root_parts) = absolute_parts(&display_path(root));
    let (file_prefix, file_parts) = absolute_parts(raw_file);
    let prefix_matches = if cfg!(windows) {
        root_prefix.eq_ignore_ascii_case(&file_prefix)
    } else {
        root_prefix == file_prefix
    };
    if !prefix_matches || file_parts.len() <= root_parts.len() {
        return None;
    }
    for (root_part, file_part) in root_parts.iter().zip(&file_parts) {
        let matches = if cfg!(windows) {
            root_part.eq_ignore_ascii_case(file_part)
        } else {
            root_part == file_part
        };
        if !matches {
            return None;
        }
    }
    let relative = file_parts[root_parts.len()..].join("/");
    if relative.is_empty() || relative.starts_with("..") || relative.starts_with('/') {
        return None;
    }
    Some(relative.strip_prefix("./").unwrap_or(&relative).to_string())
}

fn parse_failure_locations(output: &str, root: &Path) -> (Vec<Value>, Vec<String>) {
    let all_lines: Vec<&str> = output
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let start = all_lines.len().saturating_sub(2000);
    let lines = &all_lines[start..];
    let mut locations = Vec::new();
    let mut seen = HashSet::new();
    for line in lines {
        let mut matched = None;
        for pattern in STACK_PATTERNS.iter() {
            if let Some(captures) = pattern.captures(line) {
                matched = Some(captures);
                break;
            }
        }
        let Some(captures) = matched else {
            continue;
        };
        let Some(raw_capture) = captures.get(1) else {
            continue;
        };
        let raw_file = normalize_frame_path(raw_capture.as_str());
        let Some(line_capture) = captures.get(2) else {
            continue;
        };
        let Ok(line_no) = line_capture.as_str().parse::<u64>() else {
            continue;
        };
        if line_no == 0 {
            continue;
        }
        let column = captures
            .get(3)
            .and_then(|capture| capture.as_str().parse::<u64>().ok());
        let bytes = raw_file.as_bytes();
        let absolute = raw_file.starts_with('/')
            || (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'/');
        let file = if absolute {
            let Some(relative) = relative_to_root(root, &raw_file) else {
                continue;
            };
            relative
        } else {
            let Some(relative) = normalize_rel(&raw_file) else {
                continue;
            };
            relative
        };
        let key = format!("{file}:{line_no}:{}", column.unwrap_or(0));
        if !seen.insert(key) {
            continue;
        }
        locations.push(json!({
            "file": file,
            "line": line_no,
            "column": column,
            "raw": line.trim().chars().take(300).collect::<String>(),
        }));
    }
    locations.truncate(60);
    let mut failed_tests = Vec::new();
    for line in lines {
        if let Some(captures) = FAILED_TEST.captures(line.trim())
            && let Some(test) = captures.get(1)
            && !failed_tests.iter().any(|value| value == test.as_str())
        {
            failed_tests.push(test.as_str().to_string());
        }
    }
    failed_tests.truncate(40);
    (locations, failed_tests)
}

fn unique_push(values: &mut Vec<String>, seen: &mut HashSet<String>, value: String) {
    if seen.insert(value.clone()) {
        values.push(value);
    }
}

pub fn diagnose(
    index: &CodeIndex,
    output: &str,
    changed_files: &[String],
    fallback_files: &[String],
    max_attempts: usize,
) -> Value {
    let (locations, failed_tests) = parse_failure_locations(output, index.root());
    let changed = normalize_files(changed_files);
    let mut files = Vec::new();
    let mut file_set = HashSet::new();
    for location in &locations {
        if let Some(file) = location["file"].as_str()
            && index.has_file(file)
        {
            unique_push(&mut files, &mut file_set, file.to_string());
        }
    }
    for file in changed {
        unique_push(&mut files, &mut file_set, file);
    }
    let related_input = if files.is_empty() {
        normalize_files(fallback_files)
    } else {
        files.clone()
    };
    let related = related_tests(index, &related_input, 25);
    let related_tests = related["tests"].as_array().cloned().unwrap_or_default();
    let mut focus_files = files.clone();
    let mut focus_set = file_set;
    for test in &related_tests {
        if let Some(file) = test["file"].as_str() {
            unique_push(&mut focus_files, &mut focus_set, file.to_string());
        }
    }
    focus_files.truncate(30);
    let mut steps = Vec::new();
    if let Some(first) = locations.first() {
        steps.push(format!(
            "Fix first failing location: {}:{}",
            first["file"].as_str().unwrap_or(""),
            first["line"]
        ));
    } else {
        steps.push("Inspect the first failing command output and reproduce locally.".into());
    }
    if !failed_tests.is_empty() {
        steps.push(format!(
            "Cover failing tests: {}",
            failed_tests
                .iter()
                .take(8)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if !related_tests.is_empty() {
        let names: Vec<String> = related_tests
            .iter()
            .take(8)
            .filter_map(|test| test["file"].as_str().map(str::to_string))
            .collect();
        steps.push(format!("Run related tests first: {}", names.join(", ")));
    }
    steps.push(
        "Apply the smallest targeted change, rerun verification, and stop when green or attempts are exhausted."
            .into(),
    );
    let attempts = if max_attempts == 0 {
        3
    } else {
        max_attempts.clamp(1, 5)
    };
    json!({
        "root": display_path(index.root()),
        "locations": locations,
        "failedTests": failed_tests,
        "focusFiles": focus_files,
        "relatedTests": related_tests,
        "repairPlan": {
            "maxAttempts": attempts,
            "steps": steps,
            "focusFiles": focus_files,
        },
    })
}
