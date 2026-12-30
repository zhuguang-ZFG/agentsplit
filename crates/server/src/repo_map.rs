//! Bounded repository map: directory layout, package scripts and exported symbols.
use crate::{ApiError, ApiResult, AppState, routes::Query, session_usage::resolve_path};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::VecDeque, fs, path::Path, sync::LazyLock, time::Instant};

const NOISE_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "release",
    "dist",
    "build",
    ".cache",
    ".next",
    "coverage",
    "target",
    "venv",
    ".venv",
    "__pycache__",
    ".workbuddy-ai",
    ".workbuddy",
];
const SOURCE_EXTS: &[&str] = &[".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py"];
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_READ_BUDGET: u64 = 2 * 1024 * 1024;
const MAX_SCAN_FILES: usize = 20_000;
const MAX_SYMBOLS_PER_FILE: usize = 12;
const PRIORITY_DIRS: &[&str] = &[
    "src/",
    "public/src/",
    "tests/",
    "scripts/",
    "lib/",
    "server/",
];

const STOP_TOKENS: &[&str] = &[
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "add", "new",
    "use", "using", "please", "make", "should", "must", "need", "support",
];

static PY_DEF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^def[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(").expect("py def")
});
static PY_CLASS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^class[ \t]+([A-Za-z_][A-Za-z0-9_]*)").expect("py class"));
static JS_FN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)").expect("js function")
});
static JS_CLASS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"export\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)").expect("js class"));
static JS_CONST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)").expect("js const"));
static JS_EXPORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"export\s*\{([^}]+)\}").expect("js export list"));
static EXPORT_AS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s+as\s+").expect("export as"));

static FOCUS_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-z_$][a-z0-9_$]{1,}").expect("focus word"));
static FOCUS_CJK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\u{4E00}-\u{9FA5}]{2,}").expect("focus cjk"));

fn clip(text: &str, max_chars: f64) -> String {
    let limit = if max_chars.is_finite() {
        max_chars.floor()
    } else {
        0.0
    };
    if limit <= 0.0 {
        return String::new();
    }
    let limit = limit as usize;
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    if limit == 1 {
        return "…".to_string();
    }
    let head: String = chars[..limit - 1].iter().collect();
    format!("{head}…")
}

fn format_js_number(value: f64) -> String {
    if !value.is_finite() {
        return if value.is_nan() {
            "NaN".into()
        } else if value > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_991.0 {
        return format!("{}", value as i64);
    }
    let text = format!("{value}");
    text
}

fn extension_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

fn locale_compare(left: &str, right: &str) -> std::cmp::Ordering {
    let left_lower = left.to_lowercase();
    let right_lower = right.to_lowercase();
    left_lower.cmp(&right_lower).then_with(|| left.cmp(right))
}

fn priority_index(rel: &str) -> usize {
    PRIORITY_DIRS
        .iter()
        .position(|dir| rel.starts_with(dir))
        .unwrap_or(99)
}

#[derive(Clone, Debug)]
struct FileEntry {
    rel: String,
    name: String,
    depth: usize,
}

#[derive(Debug)]
struct TreeEntry {
    name: String,
    depth: usize,
    is_dir: bool,
}

#[derive(Default)]
struct Scan {
    entries: Vec<TreeEntry>,
    files: Vec<FileEntry>,
    dir_count: usize,
    file_count: usize,
    overflow: bool,
}

fn safe_readdir(dir: &Path) -> Vec<(String, bool)> {
    let Ok(handle) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut entries: Vec<(String, bool)> = Vec::new();
    for entry in handle.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // Match Node's Dirent checks: neither follows symlinks.
        let is_dir = file_type.is_dir();
        let is_file = file_type.is_file();
        if !is_dir && !is_file {
            continue;
        }
        entries.push((entry.file_name().to_string_lossy().into_owned(), is_dir));
    }
    entries.sort_by(|left, right| {
        let left_rank = u8::from(!left.1);
        let right_rank = u8::from(!right.1);
        left_rank
            .cmp(&right_rank)
            .then_with(|| locale_compare(&left.0, &right.0))
    });
    entries
}

fn walk_project(root: &Path, max_depth: f64) -> Scan {
    let limit_depth = {
        let depth = if max_depth.is_finite() {
            max_depth.floor()
        } else {
            0.0
        };
        if depth <= 0.0 { 1 } else { depth as usize }.max(1)
    };
    let mut scan = Scan::default();
    let mut queue: VecDeque<(std::path::PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((root.to_path_buf(), String::new(), 0));
    while let Some((abs, rel, depth)) = queue.pop_front() {
        if depth >= limit_depth {
            continue;
        }
        for (name, is_dir) in safe_readdir(&abs) {
            if NOISE_DIRS.contains(&name.as_str()) {
                continue;
            }
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let child_depth = depth + 1;
            let child_abs = abs.join(&name);
            if is_dir {
                scan.dir_count += 1;
                scan.entries.push(TreeEntry {
                    name: name.clone(),
                    depth: child_depth,
                    is_dir: true,
                });
                queue.push_back((child_abs, child_rel, child_depth));
            } else {
                scan.file_count += 1;
                if scan.file_count <= MAX_SCAN_FILES {
                    scan.files.push(FileEntry {
                        rel: child_rel.clone(),
                        name: name.clone(),
                        depth: child_depth,
                    });
                    scan.entries.push(TreeEntry {
                        name,
                        depth: child_depth,
                        is_dir: false,
                    });
                } else {
                    scan.overflow = true;
                }
            }
        }
    }
    scan
}

struct PackageInfo {
    name: String,
    scripts: Vec<String>,
    script_details: Vec<String>,
}

fn read_package_info(root: &Path) -> Option<PackageInfo> {
    let file = root.join("package.json");
    let metadata = fs::metadata(&file).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return None;
    }
    let text = fs::read_to_string(&file).ok()?;
    let data: Value = serde_json::from_str(&text).ok()?;
    let name = data
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut scripts = Vec::new();
    let mut script_details = Vec::new();
    if let Some(object) = data.get("scripts").and_then(Value::as_object) {
        for (key, value) in object {
            if let Some(raw) = value.as_str() {
                let detail: String = raw.chars().take(40).collect();
                script_details.push(format!("{key}={detail}"));
            }
            if value.is_string() && !key.is_empty() {
                scripts.push(key.clone());
            }
        }
    }
    Some(PackageInfo {
        name,
        scripts,
        script_details,
    })
}

fn extract_symbols(text: &str, ext: &str) -> Vec<String> {
    if text.is_empty() || text.contains('\0') {
        return Vec::new();
    }
    let mut found: Vec<String> = Vec::new();
    let push = |found: &mut Vec<String>, label: String| {
        if !label.is_empty() && found.len() < MAX_SYMBOLS_PER_FILE && !found.contains(&label) {
            found.push(label);
        }
    };
    if ext == ".py" {
        for captures in PY_DEF_RE.captures_iter(text) {
            if let Some(name) = captures.get(1) {
                push(&mut found, format!("def {}", name.as_str()));
            }
        }
        for captures in PY_CLASS_RE.captures_iter(text) {
            if let Some(name) = captures.get(1) {
                push(&mut found, format!("class {}", name.as_str()));
            }
        }
    } else {
        for captures in JS_FN_RE.captures_iter(text) {
            if let Some(name) = captures.get(1) {
                push(&mut found, format!("fn {}", name.as_str()));
            }
        }
        for captures in JS_CLASS_RE.captures_iter(text) {
            if let Some(name) = captures.get(1) {
                push(&mut found, format!("class {}", name.as_str()));
            }
        }
        for captures in JS_CONST_RE.captures_iter(text) {
            if let Some(name) = captures.get(1) {
                push(&mut found, format!("const {}", name.as_str()));
            }
        }
        for captures in JS_EXPORT_RE.captures_iter(text) {
            let Some(inner) = captures.get(1) else {
                continue;
            };
            let mut names: Vec<String> = Vec::new();
            for part in inner.as_str().split(',') {
                let trimmed = part.trim();
                let alias = EXPORT_AS_RE.split(trimmed).last().unwrap_or(trimmed).trim();
                if !alias.is_empty() {
                    names.push(alias.to_string());
                }
            }
            if !names.is_empty() {
                let label = format!("export {{ {} }}", names[..names.len().min(8)].join(", "));
                push(&mut found, label);
            }
        }
    }
    found
}

fn collect_symbols(
    root: &Path,
    candidates: &[&FileEntry],
    max_symbol_files: usize,
) -> Vec<(String, Vec<String>)> {
    let mut results: Vec<(String, Vec<String>)> = Vec::new();
    let mut used_bytes: u64 = 0;
    let mut shown = 0usize;
    for candidate in candidates {
        if shown >= max_symbol_files || MAX_READ_BUDGET == 0 || used_bytes >= MAX_READ_BUDGET {
            break;
        }
        let ext = extension_of(&candidate.name);
        if !SOURCE_EXTS.contains(&ext.as_str()) {
            continue;
        }
        let abs = root.join(&candidate.rel);
        let Ok(metadata) = fs::metadata(&abs) else {
            continue;
        };
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&abs) else {
            continue;
        };
        used_bytes += bytes.len() as u64;
        if bytes.contains(&0) {
            continue;
        }
        shown += 1;
        let text = String::from_utf8_lossy(&bytes);
        let symbols = extract_symbols(&text, &ext);
        results.push((candidate.rel.clone(), symbols));
    }
    results
}

fn format_tree(entries: &[TreeEntry], max_files: usize) -> Vec<String> {
    let mut lines = Vec::new();
    let mut shown_files = 0usize;
    for entry in entries {
        let indent = "  ".repeat(entry.depth.saturating_sub(1));
        if entry.is_dir {
            lines.push(format!("{indent}{}/", entry.name));
        } else {
            if shown_files >= max_files {
                continue;
            }
            shown_files += 1;
            lines.push(format!("{indent}{}", entry.name));
        }
    }
    lines
}

fn is_valid_root(project_path: &str) -> Option<String> {
    if project_path.trim().is_empty() {
        return None;
    }
    let root = resolve_path(Path::new(project_path));
    let metadata = fs::metadata(&root).ok()?;
    if !metadata.is_dir() {
        return None;
    }
    fs::read_dir(&root).ok()?;
    Some(agentsplit_projects::display_path(&root))
}

fn tokenize_focus(focus_text: &str) -> Vec<String> {
    let text = focus_text.to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    let add = |tokens: &mut Vec<String>, token: &str| {
        if token.len() >= 2 && !STOP_TOKENS.contains(&token) && !tokens.iter().any(|e| e == token) {
            tokens.push(token.to_string());
        }
    };
    for matched in FOCUS_WORD_RE.find_iter(&text) {
        let word = matched.as_str();
        if !STOP_TOKENS.contains(&word) && !tokens.iter().any(|e| e == word) {
            tokens.push(word.to_string());
        }
        for part in word.split(['_', '$', '-']) {
            add(&mut tokens, part);
        }
    }
    for matched in FOCUS_CJK_RE.find_iter(&text) {
        let chars: Vec<char> = matched.as_str().chars().collect();
        let run: String = chars.iter().collect();
        if !tokens.iter().any(|e| e == &run) {
            tokens.push(run);
        }
        for pair in chars.windows(2) {
            let token: String = pair.iter().collect();
            add(&mut tokens, &token);
        }
    }
    tokens
}

fn score_path(rel: &str, tokens: &[String]) -> usize {
    if tokens.is_empty() {
        return 0;
    }
    let lower = rel.to_lowercase();
    let mut score = 0usize;
    for token in tokens {
        if lower.contains(token) {
            score += if token.chars().count() >= 3 { 2 } else { 1 };
        }
    }
    score
}

/// Bounded planner focus summary: matched source files with symbols, priority layout, root files.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn build_planner_repo_context(
    project_path: &str,
    focus_text: &str,
    max_chars: f64,
) -> String {
    if max_chars.is_nan() || max_chars <= 0.0 {
        return String::new();
    }
    let Some(root_text) = is_valid_root(project_path) else {
        return String::new();
    };
    let root = Path::new(&root_text);
    let pkg = read_package_info(root);
    let scan = walk_project(root, 4.0);
    let tokens = tokenize_focus(focus_text);
    let source_files: Vec<&FileEntry> = scan
        .files
        .iter()
        .filter(|file| SOURCE_EXTS.contains(&extension_of(&file.name).as_str()))
        .collect();

    let mut ranked: Vec<(&FileEntry, usize)> = source_files
        .iter()
        .map(|file| (*file, score_path(&file.rel, &tokens)))
        .collect();
    ranked.sort_by(|(left, left_score), (right, right_score)| {
        right_score
            .cmp(left_score)
            .then_with(|| locale_compare(&left.rel, &right.rel))
    });
    let matched: Vec<&FileEntry> = ranked
        .iter()
        .filter(|(_, score)| *score > 0)
        .take(16)
        .map(|(file, _)| *file)
        .collect();
    let matched_symbols: std::collections::HashMap<String, Vec<String>> =
        collect_symbols(root, &matched, 12).into_iter().collect();
    let mut focus_lines: Vec<String> = Vec::new();
    for file in &matched {
        let symbols = matched_symbols.get(&file.rel);
        match symbols {
            Some(symbols) if !symbols.is_empty() => focus_lines.push(format!(
                "- {}: {}",
                file.rel,
                symbols[..symbols.len().min(8)].join(", ")
            )),
            _ => focus_lines.push(format!("- {}", file.rel)),
        }
    }

    let mut layout_files: Vec<&FileEntry> = source_files.clone();
    layout_files.sort_by(|left, right| {
        priority_index(&left.rel)
            .cmp(&priority_index(&right.rel))
            .then_with(|| left.depth.cmp(&right.depth))
            .then_with(|| locale_compare(&left.rel, &right.rel))
    });
    let layout_paths: Vec<String> = layout_files
        .into_iter()
        .take(160)
        .map(|file| file.rel.clone())
        .collect();
    let root_files: Vec<String> = scan
        .files
        .iter()
        .filter(|file| file.depth == 1 && !SOURCE_EXTS.contains(&extension_of(&file.name).as_str()))
        .map(|file| file.name.clone())
        .collect();
    let root_name = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| root_text.clone());
    let mut head = vec![format!("工程: {root_name}")];
    if let Some(pkg) = &pkg {
        if !pkg.name.is_empty() {
            head.push(format!("包名: {}", pkg.name));
        }
        if !pkg.scripts.is_empty() {
            head.push(format!("scripts: {}", pkg.script_details.join(" | ")));
        }
    }
    let mut parts = vec![head.join("\n")];
    if !focus_lines.is_empty() {
        parts.push(format!(
            "命中 focus 的文件与符号:\n{}",
            focus_lines.join("\n")
        ));
    }
    if !layout_paths.is_empty() {
        parts.push(format!(
            "主要源码路径 (优先 src/public/src/tests/scripts):\n{}",
            layout_paths.join("\n")
        ));
    }
    if !root_files.is_empty() {
        let shown: Vec<&str> = root_files.iter().take(20).map(String::as_str).collect();
        parts.push(format!("根目录其他文件: {}", shown.join(", ")));
    }
    clip(&parts.join("\n\n"), max_chars)
}

pub(crate) fn build_repo_map(
    project_path: &str,
    max_chars: f64,
    max_files: f64,
    max_depth: f64,
) -> Value {
    let started = Instant::now();
    let file_limit = {
        let floor = if max_files.is_finite() {
            max_files.floor()
        } else {
            0.0
        };
        if floor <= 0.0 { 1.0 } else { floor }.max(1.0) as usize
    };
    let Some(root_text) = is_valid_root(project_path) else {
        let fallback = clip("（无法读取工程目录…）", max_chars);
        let project = resolve_path(Path::new(if project_path.is_empty() {
            "."
        } else {
            project_path
        }));
        return json!({
            "projectPath": agentsplit_projects::display_path(&project),
            "summary": fallback,
            "fileCount": 0,
            "dirCount": 0,
            "truncated": false,
            "durationMs": started.elapsed().as_millis() as u64,
        });
    };
    let root = Path::new(&root_text);
    let root_name = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| root_text.clone());
    let pkg = read_package_info(root);
    let scan = walk_project(root, max_depth);
    let truncated_by_count = scan.file_count > file_limit || scan.overflow;

    let mut header_lines = vec![format!("工程根: {root_name}")];
    if let Some(pkg) = &pkg {
        if !pkg.name.is_empty() {
            header_lines.push(format!("包名: {}", pkg.name));
        }
        if !pkg.scripts.is_empty() {
            header_lines.push(format!(
                "scripts ({}): {}",
                pkg.scripts.len(),
                pkg.scripts.join(", ")
            ));
        }
    }
    let tree_lines = format_tree(&scan.entries, file_limit);
    let mut symbol_candidates: Vec<&FileEntry> = scan
        .files
        .iter()
        .filter(|file| SOURCE_EXTS.contains(&extension_of(&file.name).as_str()))
        .collect();
    symbol_candidates.sort_by(|left, right| {
        priority_index(&left.rel)
            .cmp(&priority_index(&right.rel))
            .then(left.depth.cmp(&right.depth))
            .then_with(|| locale_compare(&left.rel, &right.rel))
    });
    let symbol_map = collect_symbols(root, &symbol_candidates, 60);
    let symbol_lines: Vec<String> = symbol_map
        .iter()
        .filter(|(_, symbols)| !symbols.is_empty())
        .map(|(rel, symbols)| format!("- {rel}: {}", symbols.join(", ")))
        .collect();
    let mut sections = vec![
        header_lines.join("\n"),
        format!(
            "目录与文件结构 (深度 {}，共 {} 目录 / {} 文件{}):\n{}",
            format_js_number(max_depth),
            scan.dir_count,
            scan.file_count,
            if truncated_by_count {
                "，已按 maxFiles 截断展示"
            } else {
                ""
            },
            tree_lines.join("\n")
        ),
    ];
    if !symbol_lines.is_empty() {
        sections.push(format!(
            "导出符号摘要 (展示 {} 个文件):\n{}",
            symbol_lines.len().min(60),
            symbol_lines.join("\n")
        ));
    }
    let full = sections.join("\n\n");
    let summary = clip(&full, max_chars);
    let truncated_by_chars = summary.chars().count() < full.chars().count();
    json!({
        "projectPath": root_text,
        "summary": summary,
        "fileCount": scan.file_count,
        "dirCount": scan.dir_count,
        "truncated": truncated_by_count || truncated_by_chars,
        "durationMs": started.elapsed().as_millis() as u64,
    })
}

fn parse_js_number(value: &str) -> f64 {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        return u64::from_str_radix(hex, 16)
            .map(|number| number as f64)
            .unwrap_or(f64::NAN);
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn query_number(query: &Query, key: &str, fallback: f64) -> f64 {
    match query.get(key) {
        Some(value) if !value.is_empty() => parse_js_number(value),
        _ => fallback,
    }
}

pub(crate) async fn handle(state: &AppState, method: &Method, query: &Query) -> ApiResult<Value> {
    if *method != Method::GET {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let raw = query.get("path").map(String::as_str).unwrap_or("");
    let root = agentsplit_projects::resolve_directory(raw, &state.config.cwd)?;
    let root_text = agentsplit_projects::display_path(&root);
    let max_chars = query_number(query, "maxChars", 6000.0);
    let max_files = query_number(query, "maxFiles", 500.0);
    let max_depth = query_number(query, "maxDepth", 3.0);
    tokio::task::spawn_blocking(move || build_repo_map(&root_text, max_chars, max_files, max_depth))
        .await
        .map_err(ApiError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_and_extracts_symbols() {
        assert_eq!(clip("abcdef", 4.0), "abc…");
        assert_eq!(clip("abc", 4.0), "abc");
        assert_eq!(clip("abcdef", 1.0), "…");
        assert_eq!(clip("abcdef", 0.0), "");
        assert_eq!(clip("abcdef", f64::NAN), "");
        assert_eq!(format_js_number(3.0), "3");
        assert_eq!(format_js_number(f64::NAN), "NaN");

        let js = "export async function loadThing() {}\nexport class Store {}\nexport const value = 1;\nexport { alpha as beta, gamma };\n";
        let symbols = extract_symbols(js, ".js");
        assert_eq!(symbols[0], "fn loadThing");
        assert_eq!(symbols[1], "class Store");
        assert_eq!(symbols[2], "const value");
        assert_eq!(symbols[3], "export { beta, gamma }");

        let py = "def run():\n  pass\nclass Worker:\n  pass\n";
        assert_eq!(
            extract_symbols(py, ".py"),
            vec!["def run".to_string(), "class Worker".to_string()]
        );
        assert!(extract_symbols("a\0b", ".js").is_empty());
    }

    #[test]
    fn builds_repo_map_and_honors_limits() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("demo");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"demo-app","scripts":{"test":"node --test","lint":"eslint ."}}"#,
        )
        .unwrap();
        fs::write(
            root.join("src/index.js"),
            "export function start() {}\nexport const config = {};\n",
        )
        .unwrap();
        fs::write(
            root.join("node_modules/pkg/index.js"),
            "export function hidden() {}\n",
        )
        .unwrap();
        fs::write(root.join("README.md"), "# demo\n").unwrap();

        let map = build_repo_map(&root.to_string_lossy(), 6000.0, 500.0, 3.0);
        assert_eq!(map["fileCount"], 3);
        assert_eq!(map["dirCount"], 2);
        assert_eq!(map["truncated"], false);
        let summary = map["summary"].as_str().unwrap();
        assert!(summary.contains("工程根: demo"), "{summary}");
        assert!(summary.contains("包名: demo-app"), "{summary}");
        assert!(summary.contains("scripts (2):"), "{summary}");
        assert!(summary.contains("src/"), "{summary}");
        assert!(!summary.contains("node_modules"), "{summary}");
        assert!(summary.contains("src/index.js"), "{summary}");
        assert!(
            summary.contains("- src/index.js: fn start, const config"),
            "{summary}"
        );

        let small = build_repo_map(&root.to_string_lossy(), 60.0, 1.0, 1.0);
        assert_eq!(small["truncated"], true);
        assert!(small["summary"].as_str().unwrap().chars().count() <= 60);

        let missing = build_repo_map(
            &temp.path().join("missing").to_string_lossy(),
            6000.0,
            500.0,
            3.0,
        );
        assert_eq!(missing["fileCount"], 0);
        assert!(
            missing["summary"]
                .as_str()
                .unwrap()
                .contains("无法读取工程目录")
        );
    }

    #[test]
    fn planner_context_prioritizes_focus_files_and_honors_limits() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("fixture-app");
        fs::create_dir_all(root.join("src/nested")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"fixture-app","scripts":{"dev":"node dev.js","test":"node --test","build":"node build.js"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("src/a.js"),
            "export function alpha() {}\nexport async function betaAsync() {}\nexport class Beta {}\nexport const gamma = 1;\n",
        )
        .unwrap();
        fs::write(
            root.join("src/auth-login.js"),
            "export function loginUser() {}\nexport class AuthSession {}\n",
        )
        .unwrap();
        fs::write(
            root.join("src/nested/b.py"),
            "def pyHello(name):\n    return name\n",
        )
        .unwrap();
        fs::write(
            root.join("node_modules/pkg/index.js"),
            "export function pkgFn() {}\n",
        )
        .unwrap();
        fs::write(root.join("README.md"), "# fixture\n").unwrap();

        let focus = root.to_string_lossy();
        let ctx = build_planner_repo_context(&focus, "auth-login 登录认证 loginUser", 1200.0);
        assert!(!ctx.is_empty() && ctx.chars().count() <= 1200);
        assert!(ctx.contains("scripts:"), "{ctx}");
        assert!(ctx.contains("src/auth-login.js"), "{ctx}");
        assert!(
            ctx.contains("loginUser") || ctx.contains("AuthSession"),
            "{ctx}"
        );
        let auth_pos = ctx.find("src/auth-login.js").unwrap();
        if let Some(other_pos) = ctx.find("src/nested/b.py") {
            assert!(auth_pos < other_pos, "{ctx}");
        }
        assert!(!ctx.contains("node_modules"), "{ctx}");

        let small = build_planner_repo_context(&focus, "loginUser", 300.0);
        assert!(small.chars().count() <= 300);

        let missing = temp.path().join("missing");
        assert_eq!(
            build_planner_repo_context(&missing.to_string_lossy(), "", 2400.0),
            ""
        );
        assert_eq!(build_planner_repo_context(&focus, "loginUser", 0.0), "");
        assert_eq!(build_planner_repo_context(&focus, "loginUser", -5.0), "");
    }
}
