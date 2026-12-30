//! Bounded lexical source index for local code intelligence.
use crate::{ProjectError, ProjectRoot, Result, display_path};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    io::Read,
    path::Path,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "release",
    "build",
    "coverage",
    ".cache",
    ".next",
    ".venv",
    "venv",
    "__pycache__",
    "tmp",
    ".pytest_cache",
    "target",
    "out",
    ".workbuddy-ai",
];
const SOURCE_EXTS: &[&str] = &[
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".c",
    ".h", ".cc", ".cpp", ".hpp", ".php", ".rb", ".swift", ".vue", ".svelte",
];
const MAX_FILES: usize = 4000;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
const MAX_WALK_ENTRIES: usize = 50000;
const WALK_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_CACHE_ENTRIES: usize = 8;
const MAX_CACHE_BYTES: u64 = 64 * 1024 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct FileEntry {
    text: String,
    symbols: Vec<Value>,
    symbols_truncated: bool,
    imports_raw: Vec<String>,
    imports_resolved: Vec<String>,
}

pub struct CodeIndex {
    root: std::path::PathBuf,
    files: BTreeMap<String, FileEntry>,
    reverse: BTreeMap<String, Vec<String>>,
    total_bytes: u64,
    truncated: bool,
    examined_entries: usize,
    built_at: u64,
}
struct Cached {
    index: Arc<CodeIndex>,
    at: Instant,
}
struct CacheState {
    entries: HashMap<String, Cached>,
    order: VecDeque<String>,
    bytes: u64,
}
static CACHE: LazyLock<Mutex<CacheState>> = LazyLock::new(|| {
    Mutex::new(CacheState {
        entries: HashMap::new(),
        order: VecDeque::new(),
        bytes: 0,
    })
});
fn cache() -> &'static Mutex<CacheState> {
    &CACHE
}
fn cache_key(root: &Path) -> String {
    let text = root.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

pub fn load(root: &Path) -> Result<Arc<CodeIndex>> {
    let project = ProjectRoot::open(root)?;
    let key = cache_key(&project.path);
    let now = Instant::now();
    {
        let mut state = cache().lock().unwrap_or_else(|e| e.into_inner());
        let mut retained = VecDeque::new();
        while let Some(existing) = state.order.pop_front() {
            let expired = state
                .entries
                .get(&existing)
                .is_some_and(|entry| now.duration_since(entry.at) >= CACHE_TTL);
            if expired {
                if let Some(removed) = state.entries.remove(&existing) {
                    state.bytes = state.bytes.saturating_sub(removed.index.total_bytes);
                }
            } else {
                retained.push_back(existing);
            }
        }
        state.order = retained;
        if state.entries.contains_key(&key) {
            let index = state.entries[&key].index.clone();
            state.order.retain(|item| item != &key);
            state.order.push_back(key);
            return Ok(index);
        }
    }
    let index = Arc::new(build(&project)?);
    if index.total_bytes <= MAX_CACHE_BYTES {
        let mut state = cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(removed) = state.entries.remove(&key) {
            state.bytes = state.bytes.saturating_sub(removed.index.total_bytes);
            state.order.retain(|item| item != &key);
        }
        state.entries.insert(
            key.clone(),
            Cached {
                index: index.clone(),
                at: now,
            },
        );
        state.order.push_back(key.clone());
        state.bytes = state.bytes.saturating_add(index.total_bytes);
        while state.order.len() > MAX_CACHE_ENTRIES || state.bytes > MAX_CACHE_BYTES {
            if state.order.len() <= 1 {
                break;
            }
            let Some(oldest) = state.order.front().cloned() else {
                break;
            };
            if oldest == key && state.entries.len() == 1 {
                break;
            }
            state.order.pop_front();
            if let Some(removed) = state.entries.remove(&oldest) {
                state.bytes = state.bytes.saturating_sub(removed.index.total_bytes);
            }
        }
    }
    Ok(index)
}

struct Walked {
    files: Vec<String>,
    examined: usize,
    truncated: bool,
}
fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.contains(&name)
}
fn walk_sources(project: &ProjectRoot) -> Result<Walked> {
    let deadline = Instant::now() + WALK_TIMEOUT;
    let mut stack = vec![String::new()];
    let mut out = Vec::new();
    let mut examined = 0usize;
    let mut truncated = false;
    'walk: while !stack.is_empty() && out.len() < MAX_FILES {
        if Instant::now() > deadline {
            truncated = true;
            break;
        }
        let rel_dir = stack.pop().unwrap_or_default();
        let target = if rel_dir.is_empty() {
            "."
        } else {
            rel_dir.as_str()
        };
        let Ok(entries) = project.dir.read_dir(target) else {
            continue;
        };
        for entry in entries.flatten() {
            if out.len() >= MAX_FILES || examined >= MAX_WALK_ENTRIES {
                truncated = true;
                break 'walk;
            }
            examined += 1;
            if examined.is_multiple_of(128) && Instant::now() > deadline {
                truncated = true;
                break 'walk;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                if !is_ignored_dir(&name) {
                    stack.push(rel);
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let ext = Path::new(&name)
                .extension()
                .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
                .unwrap_or_default();
            let lower_name = name.to_lowercase();
            let metadata_file = lower_name.starts_with("readme")
                || lower_name.starts_with("package")
                || lower_name.starts_with("tsconfig")
                || lower_name.starts_with("pyproject")
                || lower_name.starts_with("go.mod")
                || lower_name.starts_with("cargo.toml");
            if !SOURCE_EXTS.contains(&ext.as_str()) && !metadata_file {
                continue;
            }
            out.push(rel);
        }
    }
    if out.len() >= MAX_FILES && !stack.is_empty() {
        truncated = true;
    }
    out.sort();
    Ok(Walked {
        files: out,
        examined,
        truncated,
    })
}

static JS_EXPORT_FN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)").unwrap()
});
static JS_FN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)").unwrap());
static JS_CLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)")
        .unwrap()
});
static JS_VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=").unwrap()
});
static JS_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)").unwrap()
});
static JS_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{",
    )
    .unwrap()
});
static PY_DEF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)").unwrap());
static PY_CLASS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*class\s+([A-Za-z_]\w*)").unwrap());
static GO_FUNC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)").unwrap());
static GO_TYPE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)").unwrap());
static RS_FN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)").unwrap());
static RS_TYPE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)").unwrap());
static OTHER_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:export\s+)?(?:public\s+|private\s+|protected\s+|static\s+)*(?:class|interface|struct|enum|trait|record)\s+([A-Za-z_]\w*)",
    )
    .unwrap()
});
static OTHER_FN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|virtual\s+|async\s+)*[A-Za-z_][\w:<>*&\[\]]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|$)",
    )
    .unwrap()
});

fn push_symbol(
    symbols: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    rel: &str,
    name: &str,
    kind: &'static str,
    line: usize,
    exported: bool,
) {
    let clean = name.trim();
    if clean.is_empty() {
        return;
    }
    let key = format!("{kind}:{clean}:{line}");
    if !seen.insert(key) {
        return;
    }
    let mut symbol = Map::new();
    symbol.insert("name".into(), json!(clean));
    symbol.insert("kind".into(), json!(kind));
    symbol.insert("line".into(), json!(line));
    symbol.insert("file".into(), json!(rel));
    if exported {
        symbol.insert("exported".into(), json!(true));
    }
    symbols.push(Value::Object(symbol));
}

fn scan_symbols(
    lines: &[&str],
    regex: &Regex,
    symbols: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    rel: &str,
    kind: &'static str,
    exported: bool,
) {
    for (index, line) in lines.iter().enumerate() {
        if let Some(captures) = regex.captures(line)
            && let Some(name) = captures.get(1)
        {
            push_symbol(symbols, seen, rel, name.as_str(), kind, index + 1, exported);
        }
    }
}

fn extract_symbols(rel: &str, text: &str) -> (Vec<Value>, bool) {
    let ext = Path::new(rel)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    if [
        ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ]
    .contains(&ext.as_str())
    {
        scan_symbols(
            &lines,
            &JS_EXPORT_FN,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            true,
        );
        scan_symbols(
            &lines,
            &JS_FN,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            false,
        );
        scan_symbols(
            &lines,
            &JS_CLASS,
            &mut symbols,
            &mut seen,
            rel,
            "class",
            false,
        );
        scan_symbols(
            &lines,
            &JS_VARIABLE,
            &mut symbols,
            &mut seen,
            rel,
            "variable",
            false,
        );
        scan_symbols(
            &lines,
            &JS_TYPE,
            &mut symbols,
            &mut seen,
            rel,
            "type",
            false,
        );
        for (index, line) in lines.iter().enumerate() {
            if let Some(captures) = JS_METHOD.captures(line)
                && let Some(name) = captures.get(1)
                && !["if", "for", "while", "switch", "catch", "function"].contains(&name.as_str())
            {
                push_symbol(
                    &mut symbols,
                    &mut seen,
                    rel,
                    name.as_str(),
                    "method",
                    index + 1,
                    false,
                );
            }
        }
    } else if ext == ".py" {
        scan_symbols(
            &lines,
            &PY_DEF,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            false,
        );
        scan_symbols(
            &lines,
            &PY_CLASS,
            &mut symbols,
            &mut seen,
            rel,
            "class",
            false,
        );
    } else if ext == ".go" {
        scan_symbols(
            &lines,
            &GO_FUNC,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            false,
        );
        scan_symbols(
            &lines,
            &GO_TYPE,
            &mut symbols,
            &mut seen,
            rel,
            "type",
            false,
        );
    } else if ext == ".rs" {
        scan_symbols(
            &lines,
            &RS_FN,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            false,
        );
        scan_symbols(
            &lines,
            &RS_TYPE,
            &mut symbols,
            &mut seen,
            rel,
            "type",
            false,
        );
    } else {
        scan_symbols(
            &lines,
            &OTHER_TYPE,
            &mut symbols,
            &mut seen,
            rel,
            "type",
            false,
        );
        scan_symbols(
            &lines,
            &OTHER_FN,
            &mut symbols,
            &mut seen,
            rel,
            "function",
            false,
        );
    }
    let truncated = symbols.len() > 500;
    if truncated {
        symbols.truncate(500);
    }
    (symbols, truncated)
}

static JS_QUOTE_SPEC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"['"]([^'"]+)['"]"#).unwrap());
static JS_FROM_SPEC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bfrom\s*['"][^'"]+['"]"#).unwrap());
static JS_IMPORT_SPEC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^import\s*['"][^'"]+['"]"#).unwrap());
static JS_DYNAMIC_SPEC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)"#).unwrap());
static PY_IMPORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))").unwrap());
static GO_IMPORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""([^"]+\.go)""#).unwrap());

fn js_word(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_'
}
fn js_import_start(text: &str) -> bool {
    text.strip_prefix("import").is_some_and(|rest| {
        rest.chars()
            .next()
            .is_none_or(|character| !js_word(character))
    })
}
fn js_export_start(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("export") else {
        return false;
    };
    let trimmed = rest.trim_start();
    trimmed.len() < rest.len() && (trimmed.starts_with('*') || trimmed.starts_with('{'))
}

fn extract_js_import_specs(text: &str) -> Vec<String> {
    fn push_spec(specs: &mut Vec<String>, seen: &mut HashSet<String>, spec: &str) {
        if !spec.is_empty() && seen.insert(spec.to_string()) {
            specs.push(spec.to_string());
        }
    }
    fn flush_spec(pending: &mut String, specs: &mut Vec<String>, seen: &mut HashSet<String>) {
        if let Some(captures) = JS_QUOTE_SPEC.captures(pending)
            && let Some(spec) = captures.get(1)
        {
            push_spec(specs, seen, spec.as_str());
        }
        pending.clear();
    }
    let mut specs = Vec::new();
    let mut seen = HashSet::new();
    let mut pending = String::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim();
        if pending.is_empty() {
            if js_import_start(trimmed) || js_export_start(trimmed) {
                pending.push_str(trimmed);
            }
        } else if !trimmed.is_empty() {
            pending.push(' ');
            pending.push_str(trimmed);
        }
        if !pending.is_empty() {
            let has_match = JS_QUOTE_SPEC.is_match(&pending);
            let ended = pending.contains(';')
                || JS_FROM_SPEC.is_match(&pending)
                || JS_IMPORT_SPEC.is_match(trimmed);
            if has_match && (ended || pending.chars().count() > 500) {
                flush_spec(&mut pending, &mut specs, &mut seen);
            } else if ended || pending.chars().count() > 1000 {
                pending.clear();
            }
        }
    }
    if !pending.is_empty() {
        flush_spec(&mut pending, &mut specs, &mut seen);
    }
    for captures in JS_DYNAMIC_SPEC.captures_iter(text) {
        if let Some(spec) = captures.get(1) {
            push_spec(&mut specs, &mut seen, spec.as_str());
        }
    }
    specs
}

fn posix_dirname(file: &str) -> String {
    let trimmed = file.trim_end_matches('/');
    let Some(index) = trimmed.rfind('/') else {
        return ".".into();
    };
    if index == 0 {
        return "/".into();
    }
    trimmed[..index].to_string()
}
fn posix_join(base: &str, spec: &str) -> String {
    let combined = if base.is_empty() || base == "." {
        spec.to_string()
    } else {
        format!("{base}/{spec}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in combined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            value => parts.push(value),
        }
    }
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}
fn posix_extname(file: &str) -> String {
    let base = file.rsplit('/').next().unwrap_or(file);
    let Some(index) = base.rfind('.') else {
        return String::new();
    };
    if index == 0 || index == base.len() {
        return String::new();
    }
    base[index..].to_string()
}
fn probe_project_file(
    project: &ProjectRoot,
    rel: &str,
    known: &HashSet<String>,
    cache: &mut HashMap<String, bool>,
) -> bool {
    if known.contains(rel) {
        return true;
    }
    if let Some(value) = cache.get(rel) {
        return *value;
    }
    let ok = project
        .dir
        .symlink_metadata(rel)
        .is_ok_and(|metadata| metadata.is_file() && !metadata.is_symlink());
    cache.insert(rel.to_string(), ok);
    ok
}
fn resolve_import(
    project: &ProjectRoot,
    from_rel: &str,
    spec: &str,
    known: &HashSet<String>,
    cache: &mut HashMap<String, bool>,
) -> String {
    if !spec.starts_with('.') {
        return String::new();
    }
    let normalized_spec = spec.replace('\\', "/");
    let raw = posix_join(&posix_dirname(from_rel), &normalized_spec);
    if raw.is_empty() || raw == "." || raw.starts_with("..") || raw.starts_with('/') {
        return String::new();
    }
    let mut candidates = Vec::new();
    if !posix_extname(&raw).is_empty() {
        candidates.push(raw.clone());
        if let Some(stem) = raw.strip_suffix(".js") {
            candidates.push(format!("{stem}.ts"));
            candidates.push(format!("{stem}.tsx"));
        }
    } else {
        for ext in [
            ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".go", ".rs", ".json",
        ] {
            candidates.push(format!("{raw}{ext}"));
        }
        for ext in [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"] {
            candidates.push(format!("{raw}/index{ext}"));
        }
    }
    for candidate in candidates {
        if probe_project_file(project, &candidate, known, cache) {
            return candidate;
        }
    }
    String::new()
}

fn extract_imports(
    project: &ProjectRoot,
    rel: &str,
    text: &str,
    known: &HashSet<String>,
    cache: &mut HashMap<String, bool>,
) -> (Vec<String>, Vec<String>) {
    let ext = Path::new(rel)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let mut specs = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |spec: &str| {
        if !spec.is_empty() && seen.insert(spec.to_string()) {
            specs.push(spec.to_string());
        }
    };
    if [
        ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
    ]
    .contains(&ext.as_str())
    {
        for spec in extract_js_import_specs(text) {
            push(&spec);
        }
    } else if ext == ".py" {
        for line in text.split('\n') {
            if let Some(captures) = PY_IMPORT.captures(line) {
                let selected = captures.get(1).or_else(|| captures.get(2));
                if let Some(spec) = selected {
                    push(spec.as_str());
                }
            }
        }
    } else if ext == ".go" {
        for captures in GO_IMPORT.captures_iter(text) {
            if let Some(spec) = captures.get(1) {
                push(spec.as_str());
            }
        }
    }
    let raw = specs.iter().take(100).cloned().collect();
    let mut resolved = Vec::new();
    let mut resolved_seen = HashSet::new();
    for spec in specs {
        let target = resolve_import(project, rel, &spec, known, cache);
        if !target.is_empty() && resolved_seen.insert(target.clone()) {
            resolved.push(target);
        }
    }
    (raw, resolved)
}

fn build(project: &ProjectRoot) -> Result<CodeIndex> {
    let walked = walk_sources(project)?;
    let mut truncated = walked.truncated;
    let known: HashSet<String> = walked.files.iter().cloned().collect();
    let mut probe_cache = HashMap::new();
    let mut files = BTreeMap::new();
    let mut total_bytes = 0u64;
    for rel in &walked.files {
        let Ok(mut file) = project.dir.open(rel) else {
            truncated = true;
            continue;
        };
        let Ok(metadata) = file.metadata() else {
            truncated = true;
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let size = metadata.len();
        if size > MAX_FILE_BYTES {
            truncated = true;
            continue;
        }
        if total_bytes.saturating_add(size) > MAX_TOTAL_BYTES {
            truncated = true;
            break;
        }
        let mut bytes = Vec::new();
        if Read::by_ref(&mut file)
            .take(size)
            .read_to_end(&mut bytes)
            .is_err()
        {
            truncated = true;
            continue;
        }
        total_bytes = total_bytes.saturating_add(size);
        if bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let (symbols, symbols_truncated) = extract_symbols(rel, &text);
        if symbols_truncated {
            truncated = true;
        }
        let (imports_raw, imports_resolved) =
            extract_imports(project, rel, &text, &known, &mut probe_cache);
        files.insert(
            rel.clone(),
            FileEntry {
                text,
                symbols,
                symbols_truncated,
                imports_raw,
                imports_resolved,
            },
        );
    }
    let mut reverse: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (rel, entry) in &files {
        for dependency in &entry.imports_resolved {
            reverse
                .entry(dependency.clone())
                .or_default()
                .push(rel.clone());
        }
    }
    Ok(CodeIndex {
        root: project.path.clone(),
        files,
        reverse,
        total_bytes,
        truncated,
        examined_entries: walked.examined,
        built_at: crate::millis(SystemTime::now()),
    })
}

fn lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}
fn insert_coverage(
    object: &mut Map<String, Value>,
    index_truncated: bool,
    results_truncated: bool,
) {
    object.insert("indexTruncated".into(), json!(index_truncated));
    object.insert("resultsTruncated".into(), json!(results_truncated));
    object.insert(
        "truncated".into(),
        json!(index_truncated || results_truncated),
    );
}
fn valid_symbol(term: &str) -> bool {
    !term.is_empty()
        && term.chars().next().is_some_and(|character| {
            character.is_ascii_alphabetic() || character == '_' || character == '$'
        })
        && term.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '$' | '.' | ':' | '-')
        })
}
impl CodeIndex {
    fn coverage(&self, results_truncated: bool) -> (bool, bool, bool) {
        let truncated = self.truncated || results_truncated;
        (self.truncated, results_truncated, truncated)
    }
    fn require_file<'a>(&'a self, file: &str) -> Result<(&'a str, &'a FileEntry)> {
        if file.is_empty() {
            return Err(ProjectError::new(
                400,
                "INVALID_ARGUMENTS",
                "缺少工程内文件路径 file",
            ));
        }
        let normalized = file.replace('\\', "/");
        let Some((key, entry)) = self.files.get_key_value(&normalized) else {
            return Err(ProjectError::new(
                400,
                "INVALID_ARGUMENTS",
                format!("文件不在代码索引中或不存在：{file}"),
            ));
        };
        Ok((key.as_str(), entry))
    }
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }
    pub(crate) fn files(&self) -> impl Iterator<Item = (&str, &[String])> {
        self.files
            .iter()
            .map(|(rel, entry)| (rel.as_str(), entry.imports_resolved.as_slice()))
    }
    pub(crate) fn dependents(&self, file: &str) -> &[String] {
        self.reverse.get(file).map(Vec::as_slice).unwrap_or(&[])
    }
    pub(crate) fn has_file(&self, file: &str) -> bool {
        self.files.contains_key(file)
    }
    pub fn summary(&self) -> Value {
        let symbols: usize = self.files.values().map(|entry| entry.symbols.len()).sum();
        json!({
            "root": display_path(&self.root),
            "files": self.files.len(),
            "bytes": self.total_bytes,
            "symbols": symbols,
            "builtAt": self.built_at,
            "truncated": self.truncated,
            "examinedEntries": self.examined_entries,
        })
    }
    pub fn outline(&self, file: &str) -> Result<Value> {
        let (rel, entry) = self.require_file(file)?;
        let (index_truncated, results_truncated, _) = self.coverage(false);
        let mut object = Map::new();
        insert_coverage(&mut object, index_truncated, results_truncated);
        object.insert("symbolsTruncated".into(), json!(entry.symbols_truncated));
        object.insert("file".into(), json!(rel));
        object.insert("symbols".into(), Value::Array(entry.symbols.clone()));
        object.insert(
            "imports".into(),
            json!({"raw": &entry.imports_raw, "resolved": &entry.imports_resolved}),
        );
        Ok(Value::Object(object))
    }
    pub fn symbols(&self, query: &str, kind: &str, limit: usize) -> Result<Value> {
        let term = query.trim().to_lowercase();
        if term.is_empty() {
            return Err(ProjectError::new(
                400,
                "INVALID_ARGUMENTS",
                "缺少符号查询词 query",
            ));
        }
        let cap = if limit == 0 { 40 } else { limit.clamp(1, 200) };
        let mut results: Vec<(i64, String, usize, Value)> = Vec::new();
        for (rel, entry) in &self.files {
            for symbol in &entry.symbols {
                if !kind.is_empty() && symbol["kind"].as_str() != Some(kind) {
                    continue;
                }
                let name = symbol["name"].as_str().unwrap_or("").to_lowercase();
                let score = if name == term {
                    100
                } else if name.starts_with(&term) {
                    70
                } else if name.contains(&term) {
                    40
                } else {
                    0
                };
                if score == 0 {
                    continue;
                }
                let line = symbol["line"].as_u64().unwrap_or(0) as usize;
                let mut item = symbol.clone();
                if let Some(object) = item.as_object_mut() {
                    object.insert("score".into(), json!(score));
                }
                results.push((score, rel.clone(), line, item));
            }
        }
        results.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| a.2.cmp(&b.2))
        });
        let results_truncated = results.len() > cap;
        let results: Vec<Value> = results.into_iter().take(cap).map(|item| item.3).collect();
        let (index_truncated, results_truncated, _) = self.coverage(results_truncated);
        let mut object = Map::new();
        object.insert("query".into(), json!(term));
        object.insert(
            "kind".into(),
            if kind.is_empty() {
                Value::Null
            } else {
                json!(kind)
            },
        );
        object.insert("results".into(), Value::Array(results));
        insert_coverage(&mut object, index_truncated, results_truncated);
        Ok(Value::Object(object))
    }
    fn reference_matches(&self, symbol: &str, limit: usize) -> (Vec<Value>, bool) {
        let expression = format!(
            r"(?:^|[^A-Za-z0-9_$]){}(?:[^A-Za-z0-9_$]|$)",
            regex::escape(symbol)
        );
        let Ok(pattern) = Regex::new(&expression) else {
            return (Vec::new(), false);
        };
        let cap = if limit == 0 { 80 } else { limit.clamp(1, 500) };
        let mut results = Vec::new();
        let mut truncated = false;
        'outer: for (rel, entry) in &self.files {
            for (index, line) in lines(&entry.text).into_iter().enumerate() {
                if !pattern.is_match(line) {
                    continue;
                }
                if results.len() >= cap {
                    truncated = true;
                    break 'outer;
                }
                results.push(json!({
                    "file": rel,
                    "line": index + 1,
                    "text": line.trim().chars().take(240).collect::<String>(),
                }));
            }
        }
        (results, truncated)
    }
    pub fn references(&self, symbol: &str, limit: usize) -> Result<Value> {
        let term = symbol.trim();
        if !valid_symbol(term) {
            return Err(ProjectError::new(400, "INVALID_ARGUMENTS", "symbol 不合法"));
        }
        let cap = if limit == 0 { 80 } else { limit.clamp(1, 500) };
        let (results, truncated) = self.reference_matches(term, cap);
        let (index_truncated, results_truncated, _) = self.coverage(truncated);
        let mut object = Map::new();
        object.insert("symbol".into(), json!(term));
        object.insert("results".into(), Value::Array(results));
        insert_coverage(&mut object, index_truncated, results_truncated);
        Ok(Value::Object(object))
    }
    pub fn impact(&self, file: &str, symbol: &str, depth: usize) -> Result<Value> {
        let max_depth = depth.min(5);
        let mut seeds: Vec<String> = Vec::new();
        let mut seed_set = HashSet::new();
        let mut reasons: HashMap<String, String> = HashMap::new();
        let mut references: Vec<Value> = Vec::new();
        let mut references_truncated = false;
        if !file.is_empty() {
            let (rel, _) = self.require_file(file)?;
            if seed_set.insert(rel.to_string()) {
                seeds.push(rel.to_string());
            }
            reasons.insert(rel.to_string(), "changed".into());
        }
        if !symbol.is_empty() {
            if !valid_symbol(symbol.trim()) {
                return Err(ProjectError::new(400, "INVALID_ARGUMENTS", "symbol 不合法"));
            }
            let mut defined = Vec::new();
            for (rel, entry) in &self.files {
                if entry
                    .symbols
                    .iter()
                    .any(|item| item["name"].as_str() == Some(symbol))
                {
                    if seed_set.insert(rel.clone()) {
                        seeds.push(rel.clone());
                    }
                    reasons.insert(rel.clone(), format!("defines {symbol}"));
                    defined.push(rel.clone());
                }
            }
            let reference_limit = if defined.is_empty() { 200 } else { 80 };
            let (found, found_truncated) = self.reference_matches(symbol.trim(), reference_limit);
            references_truncated = found_truncated || found.len() > 80;
            references = found;
            if defined.is_empty() {
                for reference in &references {
                    if let Some(rel) = reference["file"].as_str() {
                        if seed_set.insert(rel.to_string()) {
                            seeds.push(rel.to_string());
                        }
                        reasons.insert(rel.to_string(), format!("references {symbol}"));
                    }
                }
            }
        }
        if seeds.is_empty() {
            return Err(ProjectError::new(
                400,
                "INVALID_ARGUMENTS",
                "请提供 file 或 symbol",
            ));
        }
        let mut visited: HashSet<String> = seeds.iter().cloned().collect();
        let mut frontier = seeds.clone();
        let mut affected = Vec::new();
        for level in 1..=max_depth {
            if frontier.is_empty() {
                break;
            }
            let mut next = Vec::new();
            for file in &frontier {
                if let Some(dependents) = self.reverse.get(file) {
                    for dependent in dependents {
                        if !visited.insert(dependent.clone()) {
                            continue;
                        }
                        let reason = format!("imports {file} (depth {level})");
                        reasons.insert(dependent.clone(), reason.clone());
                        affected.push(json!({"file": dependent, "depth": level, "reason": reason}));
                        next.push(dependent.clone());
                    }
                }
            }
            frontier = next;
        }
        let seed_values: Vec<Value> = seeds
            .iter()
            .map(|file| {
                json!({
                    "file": file,
                    "reason": reasons.get(file).cloned().unwrap_or_else(|| "changed".into()),
                })
            })
            .collect();
        let reference_values: Vec<Value> = if symbol.is_empty() {
            Vec::new()
        } else {
            references.into_iter().take(80).collect()
        };
        let (index_truncated, results_truncated, _) = self.coverage(references_truncated);
        let mut object = Map::new();
        object.insert("root".into(), json!(display_path(&self.root)));
        insert_coverage(&mut object, index_truncated, results_truncated);
        object.insert("seeds".into(), Value::Array(seed_values));
        object.insert("affected".into(), Value::Array(affected));
        object.insert("references".into(), Value::Array(reference_values));
        object.insert("depth".into(), json!(max_depth));
        Ok(Value::Object(object))
    }
    pub fn search(&self, query: &str, limit: usize) -> Result<Value> {
        let mut tokens = Vec::new();
        for part in query.to_lowercase().split(|character: char| {
            !(character.is_alphanumeric() || matches!(character, '_' | '$' | '.' | '-'))
        }) {
            if part.chars().count() >= 2 {
                tokens.push(part.to_string());
                if tokens.len() >= 12 {
                    break;
                }
            }
        }
        if tokens.is_empty() {
            return Err(ProjectError::new(
                400,
                "INVALID_ARGUMENTS",
                "搜索关键词过短",
            ));
        }
        let cap = if limit == 0 { 20 } else { limit.clamp(1, 100) };
        let mut matches: Vec<(i64, String, Value)> = Vec::new();
        for (rel, entry) in &self.files {
            let lower_path = rel.to_lowercase();
            let symbols: Vec<String> = entry
                .symbols
                .iter()
                .filter_map(|symbol| symbol["name"].as_str().map(str::to_lowercase))
                .collect();
            let path_boost = tokens
                .iter()
                .map(|token| if lower_path.contains(token) { 2 } else { 0 })
                .sum::<i64>();
            let symbol_boost = tokens
                .iter()
                .map(|token| {
                    if symbols.iter().any(|name| name.contains(token)) {
                        2
                    } else {
                        0
                    }
                })
                .sum::<i64>();
            let mut best: Option<(i64, usize, String)> = None;
            for (index, line) in lines(&entry.text).into_iter().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                let lower = line.to_lowercase();
                let line_score = tokens
                    .iter()
                    .map(|token| if lower.contains(token) { 3 } else { 0 })
                    .sum::<i64>();
                if line_score == 0 {
                    continue;
                }
                let score = line_score + path_boost + symbol_boost;
                if best.as_ref().is_none_or(|(current, _, _)| score > *current) {
                    best = Some((
                        score,
                        index + 1,
                        line.trim().chars().take(240).collect::<String>(),
                    ));
                }
            }
            if let Some((score, line, text)) = best {
                matches.push((
                    score,
                    rel.clone(),
                    json!({"file": rel, "line": line, "text": text, "score": score}),
                ));
            }
        }
        matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let results_truncated = matches.len() > cap;
        let results: Vec<Value> = matches.into_iter().take(cap).map(|item| item.2).collect();
        let (index_truncated, results_truncated, _) = self.coverage(results_truncated);
        let mut object = Map::new();
        object.insert("query".into(), json!(query));
        object.insert("tokens".into(), json!(tokens));
        object.insert("results".into(), Value::Array(results));
        insert_coverage(&mut object, index_truncated, results_truncated);
        Ok(Value::Object(object))
    }
}
