//! Process-based project session discovery for `/api/projects/sessions`.
use crate::processes::{self, ProcessInfo, ProcessMap};
use crate::{ApiResult, AppState};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

const SHELLS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "csh",
    "tcsh",
    "ash",
    "busybox",
    "pwsh",
    "powershell",
    "cmd",
    "wsl",
    "nu",
    "elvish",
    "xonsh",
];
const SIMPLE_WRAPPERS: &[&str] = &[
    "env", "nohup", "time", "exec", "command", "sudo", "doas", "stdbuf", "nice", "ionice",
];
const RUNTIME_WRAPPERS: &[&str] = &[
    "node", "nodejs", "bun", "deno", "tsx", "ts-node", "python", "python3", "python2", "py", "uv",
    "uvx", "pipx", "npx", "bunx", "pnpm", "npm", "yarn", "corepack",
];

static SHELL_C_FLAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^-[a-z]*c[a-z]*$").expect("shell c flag"));
static ENV_ASSIGN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*=").expect("env assign"));
static WRAPPER_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)@(latest|next|[0-9][\w.+-]*)$").expect("suffix"));

pub(crate) struct CatalogIndex {
    by_executable: HashMap<String, String>,
    hints: Vec<(String, String)>,
    pub(crate) by_id: HashMap<String, Value>,
    title_patterns: Vec<(String, Vec<Regex>)>,
    output_patterns: Vec<(String, Vec<Regex>)>,
}

fn executable_key(value: &str) -> String {
    let trimmed = value.trim().trim_matches(['"', '\'']);
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_lowercase();
    for extension in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stripped) = base.strip_suffix(extension) {
            return stripped.to_string();
        }
    }
    base
}

fn normalize_for_match(value: &str) -> String {
    let lowered = value.to_lowercase().replace('\\', "/");
    let mut out = String::with_capacity(lowered.len());
    let mut last_slash = false;
    for ch in lowered.chars() {
        if ch == '/' {
            if last_slash {
                continue;
            }
            last_slash = true;
        } else {
            last_slash = false;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn build_catalog_index(catalog: &Value) -> CatalogIndex {
    let mut by_executable: HashMap<String, String> = HashMap::new();
    let mut hints: Vec<(String, String)> = Vec::new();
    let mut by_id: HashMap<String, Value> = HashMap::new();
    let mut title_patterns: Vec<(String, Vec<Regex>)> = Vec::new();
    let mut output_patterns: Vec<(String, Vec<Regex>)> = Vec::new();
    let adapters = catalog["adapters"].as_array().cloned().unwrap_or_default();
    for adapter in &adapters {
        let id = adapter["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() {
            continue;
        }
        by_id.insert(id.clone(), adapter.clone());
        let command = adapter["command"].as_str().unwrap_or("");
        if !command.is_empty() {
            let mut names = vec![command.to_string()];
            if let Some(aliases) = adapter["aliases"].as_array() {
                for alias in aliases {
                    if let Some(alias) = alias.as_str() {
                        names.push(alias.to_string());
                    }
                }
            }
            for name in names {
                let key = executable_key(&name);
                if !key.is_empty() {
                    by_executable.entry(key).or_insert_with(|| id.clone());
                }
            }
        }
        let compile_patterns = |key: &str| -> Vec<Regex> {
            adapter
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter_map(|source| {
                    regex::RegexBuilder::new(source)
                        .case_insensitive(true)
                        .build()
                        .ok()
                })
                .collect()
        };
        title_patterns.push((id.clone(), compile_patterns("titlePatterns")));
        output_patterns.push((id.clone(), compile_patterns("outputPatterns")));
        if let Some(package_hints) = adapter["packageHints"].as_array() {
            for hint in package_hints {
                if let Some(hint) = hint.as_str() {
                    let normalized = hint.to_lowercase().replace('\\', "/");
                    if !normalized.is_empty() {
                        hints.push((normalized, id.clone()));
                    }
                }
            }
        }
    }
    hints.sort_by_key(|hint| std::cmp::Reverse(hint.0.len()));
    CatalogIndex {
        by_executable,
        hints,
        by_id,
        title_patterns,
        output_patterns,
    }
}

impl CatalogIndex {
    pub(crate) fn program_status_agent(&self, app: &str) -> Option<String> {
        let direct = app.trim().to_lowercase();
        if direct.is_empty() {
            return None;
        }
        if self.by_id.contains_key(&direct) {
            return Some(direct);
        }
        let key = executable_key(&direct);
        if key.is_empty() {
            return None;
        }
        self.by_executable.get(&key).cloned()
    }
}

struct IdentityMatch {
    agent_id: String,
    via: &'static str,
    matched: String,
}

fn hint_boundary_match(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    for (index, _) in haystack.match_indices(needle) {
        let before = haystack[..index].chars().next_back();
        let after = haystack[index + needle.len()..].chars().next();
        let before_ok = before.is_none_or(|ch| ch.is_whitespace() || "/\"'=;:(,".contains(ch));
        let after_ok = after.is_none_or(|ch| ch.is_whitespace() || "/\"'=;),.@".contains(ch));
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

fn match_by_package_hint(text: &str, index: &CatalogIndex) -> Option<IdentityMatch> {
    let haystack = normalize_for_match(text);
    for (hint, agent_id) in &index.hints {
        let needle = hint.trim_end_matches('/');
        if needle.is_empty() || !haystack.contains(needle) {
            continue;
        }
        if hint_boundary_match(&haystack, needle) {
            return Some(IdentityMatch {
                agent_id: agent_id.clone(),
                via: "package",
                matched: hint.clone(),
            });
        }
    }
    None
}

fn match_by_executable(
    token: &str,
    index: &CatalogIndex,
    seen: &HashSet<String>,
) -> Option<IdentityMatch> {
    let key = executable_key(token);
    if key.is_empty() || seen.contains(&key) {
        return None;
    }
    index.by_executable.get(&key).map(|agent_id| IdentityMatch {
        agent_id: agent_id.clone(),
        via: "executable",
        matched: key,
    })
}

fn tokenize_command_line(command_line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    for ch in command_line.chars() {
        if let Some(active) = quote {
            if ch == active {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            has_token = true;
            continue;
        }
        if ch.is_whitespace() {
            if has_token || !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
                has_token = false;
            }
            continue;
        }
        current.push(ch);
        has_token = true;
    }
    if has_token || !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn identify_argv(
    input: &str,
    index: &CatalogIndex,
    depth: usize,
    seen: &HashSet<String>,
) -> Option<IdentityMatch> {
    identify_tokens(tokenize_command_line(input), index, depth, seen)
}

fn identify_tokens(
    mut tokens: Vec<String>,
    index: &CatalogIndex,
    depth: usize,
    seen: &HashSet<String>,
) -> Option<IdentityMatch> {
    if depth > 4 {
        return None;
    }
    if tokens.is_empty() {
        return None;
    }
    let mut cursor = 0usize;
    while cursor < tokens.len() {
        let raw = &tokens[cursor];
        if ENV_ASSIGN_RE.is_match(raw) {
            cursor += 1;
            continue;
        }
        let key = executable_key(raw);
        if SIMPLE_WRAPPERS.contains(&key.as_str()) {
            cursor += 1;
            while cursor < tokens.len() && tokens[cursor].starts_with('-') {
                let flag = tokens[cursor].clone();
                cursor += 1;
                if matches!(flag.as_str(), "-u" | "-g" | "-n" | "-o" | "-e")
                    && cursor < tokens.len()
                {
                    cursor += 1;
                }
            }
            continue;
        }
        break;
    }
    tokens = tokens[cursor..].to_vec();
    while tokens
        .first()
        .is_some_and(|token| token == "&" || token == ".")
    {
        tokens.remove(0);
    }
    if tokens.is_empty() {
        return None;
    }
    let first = tokens[0].clone();
    let first_key = executable_key(&first);

    if SHELLS.contains(&first_key.as_str()) {
        let mut cmd_index: Option<usize> = None;
        for (position, token) in tokens.iter().enumerate().skip(1) {
            let lower = token.to_lowercase();
            if ["-c", "-lc", "-ic", "-lic", "/c", "-command", "-cmd"].contains(&lower.as_str()) {
                cmd_index = Some(position + 1);
                break;
            }
            if SHELL_C_FLAG_RE.is_match(token) {
                cmd_index = Some(position + 1);
                break;
            }
        }
        if let Some(index_start) = cmd_index
            && index_start < tokens.len()
        {
            let inner = tokens[index_start..].join(" ");
            return identify_argv(&inner, index, depth + 1, seen);
        }
        return None;
    }

    if RUNTIME_WRAPPERS.contains(&first_key.as_str()) {
        let rest: Vec<&String> = tokens
            .iter()
            .skip(1)
            .filter(|token| !token.starts_with('-'))
            .collect();
        if let Some(arg) = rest.first() {
            let stripped = match WRAPPER_SUFFIX_RE.find(arg) {
                Some(matched) => &arg[..matched.start()],
                None => arg.as_str(),
            };
            let key = executable_key(stripped);
            if !key.is_empty()
                && let Some(agent_id) = index.by_executable.get(&key)
            {
                return Some(IdentityMatch {
                    agent_id: agent_id.clone(),
                    via: "wrapper",
                    matched: key,
                });
            }
        }
        return match_by_package_hint(&tokens.join(" "), index);
    }

    if let Some(direct) = match_by_executable(&first, index, seen) {
        return Some(direct);
    }
    match_by_package_hint(&tokens.join(" "), index)
}

fn identify_process(process: &ProcessInfo, index: &CatalogIndex) -> Option<IdentityMatch> {
    let command_line = if !process.command_line.is_empty() {
        process.command_line.as_str()
    } else {
        process.name.as_str()
    };
    let seen = HashSet::new();
    if let Some(matched) = identify_argv(command_line, index, 0, &seen) {
        return Some(matched);
    }
    if !process.name.is_empty() {
        let key = executable_key(&process.name);
        if let Some(agent_id) = index.by_executable.get(&key) {
            return Some(IdentityMatch {
                agent_id: agent_id.clone(),
                via: "executable",
                matched: key,
            });
        }
    }
    None
}

pub(crate) struct AgentCandidate {
    pub(crate) agent_id: String,
    pub(crate) via: &'static str,
    pub(crate) matched: String,
    pub(crate) depth: usize,
    pub(crate) pid: u32,
    pub(crate) ppid: u32,
    pub(crate) name: String,
    pub(crate) command_line: String,
    pub(crate) created_at: u64,
}

pub(crate) fn select_foreground_agent(
    snapshot: &ProcessMap,
    root_pid: Option<u32>,
    index: &CatalogIndex,
) -> Option<AgentCandidate> {
    let root_pid = root_pid.filter(|pid| *pid > 0)?;
    if snapshot.is_empty() {
        return None;
    }
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in snapshot.values() {
        children.entry(process.ppid).or_default().push(process.pid);
    }
    let mut queue: Vec<(u32, usize)> = children
        .get(&root_pid)
        .into_iter()
        .flatten()
        .map(|pid| (*pid, 1usize))
        .collect();
    let mut candidates = Vec::new();
    let mut visited: HashSet<u32> = HashSet::new();
    let mut cursor = 0usize;
    while cursor < queue.len() {
        let (pid, depth) = queue[cursor];
        cursor += 1;
        if !visited.insert(pid) {
            continue;
        }
        let Some(process) = snapshot.get(&pid) else {
            continue;
        };
        if let Some(matched) = identify_process(process, index) {
            candidates.push(AgentCandidate {
                agent_id: matched.agent_id,
                via: matched.via,
                matched: matched.matched,
                depth,
                pid: process.pid,
                ppid: process.ppid,
                name: process.name.clone(),
                command_line: process.command_line.clone(),
                created_at: process.created_at,
            });
        }
        if let Some(kids) = children.get(&pid) {
            for child in kids {
                queue.push((*child, depth + 1));
            }
        }
    }
    candidates.sort_by(|left, right| {
        left.depth
            .cmp(&right.depth)
            .then_with(|| right.created_at.cmp(&left.created_at))
            .then_with(|| right.pid.cmp(&left.pid))
    });
    candidates.into_iter().next()
}

fn is_shell_executable(name: &str) -> bool {
    SHELLS.contains(&executable_key(name).as_str())
}

struct TerminalRule {
    name: Regex,
    label: &'static str,
    path: Option<Regex>,
}

static TERMINAL_RULES: LazyLock<Vec<TerminalRule>> = LazyLock::new(|| {
    let rule = |pattern: &str, label: &'static str, path: Option<&str>| TerminalRule {
        name: Regex::new(&format!("(?i){pattern}")).expect("terminal rule"),
        label,
        path: path
            .map(|pattern| Regex::new(&format!("(?i){pattern}")).expect("terminal path rule")),
    };
    vec![
        rule(r"windowsterminal|^wt(\.exe)?$", "Windows Terminal", None),
        rule(
            r"^code(?: - insiders|-insiders)?(?: helper(?: \([^)]*\))?)?(?:\.exe)?$",
            "VS Code 终端",
            Some(r"(?:^|[\\/])visual studio code(?: - insiders)?\.app[\\/]"),
        ),
        rule(
            r"^clion(?:64)?(?:\.exe)?$",
            "CLion 终端",
            Some(r"(?:^|[\\/])clion(?:\.app|(?:[ -]?20\d{2}[^\\/]*))?[\\/]"),
        ),
        rule(r"^cursor(\.exe)?$", "Cursor 终端", None),
        rule(r"wezterm", "WezTerm", None),
        rule(r"alacritty", "Alacritty", None),
        rule(r"tabby", "Tabby", None),
        rule(r"mintty", "Mintty", None),
        rule(r"openconsole|conhost", "Windows 控制台", None),
        rule(r"^tmux(\.exe)?$", "tmux", None),
        rule(
            r"gnome-terminal|kgx|konsole|xterm|kitty|foot",
            "Linux 终端",
            None,
        ),
        rule(r"iterm|ghostty|terminal", "macOS 终端", None),
        rule(r"agentsplit", "AgentSplit", None),
    ]
});

fn base_name(name: &str) -> String {
    name.rsplit(['/', '\\']).next().unwrap_or(name).to_string()
}

fn executable_from_command_line(command_line: &str) -> String {
    let text = command_line.trim();
    if text.is_empty() {
        return String::new();
    }
    let first = text.chars().next().unwrap_or('\0');
    if first == '"' || first == '\'' {
        let rest = &text[first.len_utf8()..];
        return match rest.find(first) {
            Some(end) => rest[..end].to_string(),
            None => rest.to_string(),
        };
    }
    text.split_whitespace().next().unwrap_or("").to_string()
}

fn infer_terminal_hint(parent_chain: &[String], parent_command_lines: &[String]) -> String {
    let names: Vec<String> = parent_chain.iter().map(|name| base_name(name)).collect();
    let executables: Vec<String> = parent_command_lines
        .iter()
        .map(|line| executable_from_command_line(line))
        .collect();
    for rule in TERMINAL_RULES.iter() {
        if names.iter().any(|name| rule.name.is_match(name)) {
            return rule.label.to_string();
        }
        if let Some(path) = &rule.path
            && executables.iter().any(|value| path.is_match(value))
        {
            return rule.label.to_string();
        }
    }
    String::new()
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(crate) fn is_path_inside_project(child: &str, parent: &str) -> bool {
    let child = child.trim().trim_matches(['"', '\'']);
    let parent = parent.trim().trim_matches(['"', '\'']);
    if child.is_empty() || parent.is_empty() {
        return false;
    }
    let resolve = |value: &str| -> Option<String> {
        let raw = PathBuf::from(value);
        let absolute = std::path::absolute(&raw).ok()?;
        let normalized = normalize_lexical(&absolute);
        let mut text = normalized.to_string_lossy().replace('\\', "/");
        while text.len() > 1 && text.ends_with('/') && !text.ends_with(":/") {
            text.pop();
        }
        if cfg!(windows) {
            text = text.to_lowercase();
        }
        Some(text)
    };
    let (Some(child), Some(parent)) = (resolve(child), resolve(parent)) else {
        return false;
    };
    if child == parent {
        return true;
    }
    let prefix = if parent.ends_with('/') {
        parent
    } else {
        format!("{parent}/")
    };
    child.starts_with(&prefix)
}

fn natural_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    let left_chars: Vec<char> = left.chars().collect();
    let right_chars: Vec<char> = right.chars().collect();
    let mut li = 0usize;
    let mut ri = 0usize;
    while li < left_chars.len() && ri < right_chars.len() {
        if left_chars[li].is_ascii_digit() && right_chars[ri].is_ascii_digit() {
            let mut lj = li;
            while lj < left_chars.len() && left_chars[lj].is_ascii_digit() {
                lj += 1;
            }
            let mut rj = ri;
            while rj < right_chars.len() && right_chars[rj].is_ascii_digit() {
                rj += 1;
            }
            let lnum: String = left_chars[li..lj].iter().collect();
            let rnum: String = right_chars[ri..rj].iter().collect();
            let ltrim = lnum.trim_start_matches('0');
            let rtrim = rnum.trim_start_matches('0');
            let order = ltrim
                .len()
                .cmp(&rtrim.len())
                .then_with(|| ltrim.cmp(rtrim))
                .then_with(|| lnum.len().cmp(&rnum.len()));
            if order != std::cmp::Ordering::Equal {
                return order;
            }
            li = lj;
            ri = rj;
            continue;
        }
        let order = left_chars[li].cmp(&right_chars[ri]);
        if order != std::cmp::Ordering::Equal {
            return order;
        }
        li += 1;
        ri += 1;
    }
    left_chars.len().cmp(&right_chars.len())
}

struct PaneView {
    id: String,
    title: String,
    cwd: String,
    root_pid: Option<u32>,
    running: bool,
    status: String,
    status_rule: Value,
    status_source: Value,
    agent_id: Option<String>,
}

fn status_order(status: &str) -> u8 {
    match status {
        "blocked" => 0,
        "working" => 1,
        "idle" => 2,
        "unknown" => 3,
        "exited" => 4,
        _ => 5,
    }
}

fn public_agent(adapter: &Value, has_manifest: &HashSet<String>) -> Option<Value> {
    let id = adapter.get("id").and_then(Value::as_str)?;
    Some(json!({
        "id": id,
        "name": adapter.get("name").and_then(Value::as_str).unwrap_or(""),
        "glyph": adapter.get("glyph").cloned().unwrap_or(Value::Null),
        "color": adapter.get("color").cloned().unwrap_or(Value::Null),
        "hasManifest": has_manifest.contains(id),
    }))
}

pub(crate) struct SignalMatch {
    pub(crate) agent_id: String,
    pub(crate) source: &'static str,
}

pub(crate) fn detect_agent_from_signals(
    index: &CatalogIndex,
    title: &str,
    screen: &str,
) -> Option<SignalMatch> {
    let title_text = title.trim();
    if !title_text.is_empty() {
        for (adapter_id, patterns) in &index.title_patterns {
            for pattern in patterns {
                if pattern.is_match(title_text) {
                    return Some(SignalMatch {
                        agent_id: adapter_id.clone(),
                        source: "title",
                    });
                }
            }
        }
    }
    let chars: Vec<char> = screen.chars().collect();
    let tail: String = chars[chars.len().saturating_sub(8000)..].iter().collect();
    if !tail.is_empty() {
        for (adapter_id, patterns) in &index.output_patterns {
            for pattern in patterns {
                if pattern.is_match(&tail) {
                    return Some(SignalMatch {
                        agent_id: adapter_id.clone(),
                        source: "screen",
                    });
                }
            }
        }
    }
    None
}

pub(crate) async fn discover_route(state: &AppState, project: &Path) -> ApiResult<Value> {
    let started = std::time::Instant::now();
    let project_path = PathBuf::from(agentsplit_projects::display_path(project));
    let project_text = project_path.to_string_lossy().to_string();
    let root = state.config.cwd.clone();

    let mut snapshot = processes::snapshot(&root).await.unwrap_or_default();
    let index = build_catalog_index(&state.catalog());
    let missing: Vec<u32> = snapshot
        .values()
        .filter(|process| process.cwd.is_empty() && identify_process(process, &index).is_some())
        .map(|process| process.pid)
        .collect();
    let missing_checked = missing.len();
    let cwds = if missing.is_empty() {
        HashMap::new()
    } else {
        processes::resolve_cwds(&root, &missing).await
    };
    for (pid, cwd) in &cwds {
        if let Some(process) = snapshot.get_mut(pid)
            && process.cwd.is_empty()
        {
            process.cwd = cwd.clone();
        }
    }

    let has_manifest: HashSet<String> = state
        .manifest_versions
        .lock()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();

    let panes: Vec<PaneView> = state
        .panes
        .list()
        .into_iter()
        .filter_map(|meta| {
            let id = meta.get("id").and_then(Value::as_str)?.to_string();
            let agent_id = meta
                .get("agent")
                .and_then(|agent| agent.get("id"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    meta.get("manualAgentId")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
                .map(str::to_string);
            Some(PaneView {
                id,
                title: meta
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                cwd: meta
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                root_pid: meta
                    .get("pid")
                    .and_then(Value::as_u64)
                    .map(|value| value as u32),
                running: meta.get("running") != Some(&Value::Bool(false)),
                status: meta
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                status_rule: meta.get("statusRule").cloned().unwrap_or(Value::Null),
                status_source: meta.get("statusSource").cloned().unwrap_or(Value::Null),
                agent_id,
            })
        })
        .collect();

    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in snapshot.values() {
        children.entry(process.ppid).or_default().push(process.pid);
    }
    let mut all_pane_pids: HashSet<u32> = HashSet::new();
    let running_panes: Vec<&PaneView> = panes.iter().filter(|pane| pane.running).collect();
    for pane in &running_panes {
        let Some(root_pid) = pane.root_pid else {
            continue;
        };
        all_pane_pids.insert(root_pid);
        let mut queue: Vec<u32> = children.get(&root_pid).cloned().unwrap_or_default();
        let mut cursor = 0usize;
        while cursor < queue.len() {
            let pid = queue[cursor];
            cursor += 1;
            if !all_pane_pids.insert(pid) {
                continue;
            }
            if let Some(kids) = children.get(&pid) {
                queue.extend(kids.iter().copied());
            }
        }
    }

    struct PaneSession {
        value: Value,
        status: String,
        pane_id: String,
    }
    let mut pane_sessions: Vec<PaneSession> = Vec::new();
    for pane in &running_panes {
        let matched = pane
            .root_pid
            .and_then(|root_pid| select_foreground_agent(&snapshot, Some(root_pid), &index));
        let agent_id = matched
            .as_ref()
            .map(|candidate| candidate.agent_id.clone())
            .or_else(|| pane.agent_id.clone());
        let Some(agent_id) = agent_id else {
            continue;
        };
        let Some(adapter) = index.by_id.get(&agent_id) else {
            continue;
        };
        let matched_process = matched
            .as_ref()
            .and_then(|candidate| snapshot.get(&candidate.pid));
        let cwd = matched_process
            .map(|process| process.cwd.clone())
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or_else(|| pane.cwd.clone());
        if !is_path_inside_project(&cwd, &project_text) {
            continue;
        }
        let Some(agent) = public_agent(adapter, &has_manifest) else {
            continue;
        };
        let pid = matched
            .as_ref()
            .map(|candidate| candidate.pid)
            .or(pane.root_pid);
        let command_line = matched_process
            .map(|process| process.command_line.clone())
            .unwrap_or_default();
        let value = json!({
            "source": "pane",
            "paneId": pane.id,
            "title": pane.title,
            "agent": agent,
            "status": pane.status,
            "statusRule": pane.status_rule,
            "statusSource": pane.status_source,
            "identitySource": matched.as_ref().map(|candidate| candidate.via),
            "identityMatched": matched.as_ref().map(|candidate| candidate.matched.clone()),
            "cwd": cwd,
            "pid": pid.map(|value| json!(value)).unwrap_or(Value::Null),
            "commandLine": command_line,
            "location": {
                "kind": "pane",
                "paneId": pane.id,
                "label": format!("本应用 · 窗格 {}", pane.id),
            },
        });
        pane_sessions.push(PaneSession {
            value,
            status: pane.status.clone(),
            pane_id: pane.id.clone(),
        });
    }

    struct ExternalCandidate {
        process: ProcessInfo,
        agent_id: String,
        matched: String,
        via: &'static str,
        cwd: String,
    }
    let mut candidates: Vec<ExternalCandidate> = Vec::new();
    let server_pid = std::process::id();
    for process in snapshot.values() {
        if process.pid == 0 || process.pid == server_pid {
            continue;
        }
        if all_pane_pids.contains(&process.pid) {
            continue;
        }
        if is_shell_executable(&process.name) {
            continue;
        }
        let Some(matched) = identify_process(process, &index) else {
            continue;
        };
        if process.cwd.is_empty() || !is_path_inside_project(&process.cwd, &project_text) {
            continue;
        }
        candidates.push(ExternalCandidate {
            process: process.clone(),
            agent_id: matched.agent_id,
            matched: matched.matched,
            via: matched.via,
            cwd: process.cwd.clone(),
        });
    }
    let candidate_by_pid: HashMap<u32, &ExternalCandidate> = candidates
        .iter()
        .map(|candidate| (candidate.process.pid, candidate))
        .collect();
    let has_same_agent_ancestor = |candidate: &ExternalCandidate| -> bool {
        let mut current_pid = candidate.process.ppid;
        for _ in 0..24 {
            if current_pid == 0 {
                break;
            }
            if let Some(ancestor) = candidate_by_pid.get(&current_pid)
                && ancestor.agent_id == candidate.agent_id
            {
                return true;
            }
            let Some(parent) = snapshot.get(&current_pid) else {
                break;
            };
            if parent.ppid == parent.pid {
                break;
            }
            current_pid = parent.ppid;
        }
        false
    };

    let mut external_sessions: Vec<Value> = Vec::new();
    for candidate in &candidates {
        if has_same_agent_ancestor(candidate) {
            continue;
        }
        let Some(adapter) = index.by_id.get(&candidate.agent_id) else {
            continue;
        };
        let Some(agent) = public_agent(adapter, &has_manifest) else {
            continue;
        };
        let mut parent_chain: Vec<String> = Vec::new();
        let mut parent_command_lines: Vec<String> = Vec::new();
        let mut parent_processes: Vec<Value> = Vec::new();
        let mut parent = snapshot.get(&candidate.process.ppid);
        for _ in 0..12 {
            let Some(current) = parent else {
                break;
            };
            let parent_name = if !current.name.is_empty() {
                base_name(&current.name)
            } else {
                base_name(&current.command_line)
            };
            parent_chain.push(parent_name.clone());
            parent_command_lines.push(current.command_line.clone());
            parent_processes.push(json!({"pid": current.pid, "name": parent_name}));
            if current.ppid == current.pid {
                break;
            }
            parent = snapshot.get(&current.ppid);
        }
        let terminal_hint = infer_terminal_hint(&parent_chain, &parent_command_lines);
        let label = if terminal_hint.is_empty() {
            "外部终端".to_string()
        } else {
            format!("外部 · {terminal_hint}")
        };
        external_sessions.push(json!({
            "source": "external",
            "pid": candidate.process.pid,
            "ppid": candidate.process.ppid,
            "agent": agent,
            "identitySource": candidate.via,
            "identityMatched": candidate.matched,
            "cwd": candidate.cwd,
            "commandLine": candidate.process.command_line,
            "parentChain": parent_chain,
            "parentProcesses": parent_processes,
            "terminalHint": terminal_hint,
            "startedAt": candidate.process.created_at,
            "location": {
                "kind": "external",
                "pid": candidate.process.pid,
                "label": label,
            },
        }));
    }

    pane_sessions.sort_by(|left, right| {
        status_order(&left.status)
            .cmp(&status_order(&right.status))
            .then_with(|| natural_cmp(&left.pane_id, &right.pane_id))
    });
    external_sessions.sort_by(|left, right| {
        let left_name = left["agent"]["name"].as_str().unwrap_or("");
        let right_name = right["agent"]["name"].as_str().unwrap_or("");
        left_name
            .cmp(right_name)
            .then_with(|| {
                left["cwd"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(right["cwd"].as_str().unwrap_or(""))
            })
            .then_with(|| {
                left["pid"]
                    .as_u64()
                    .unwrap_or(0)
                    .cmp(&right["pid"].as_u64().unwrap_or(0))
            })
    });
    let pane_count = pane_sessions.len();
    let external_count = external_sessions.len();
    let mut sessions: Vec<Value> = pane_sessions
        .into_iter()
        .map(|session| session.value)
        .collect();
    sessions.extend(external_sessions);

    let scanned_at = processes::now_ms();
    let duration = started.elapsed().as_millis() as u64;
    let process_count = snapshot.len();
    let interval = if cfg!(windows) { 2500 } else { 1500 };
    Ok(json!({
        "projectPath": project_text,
        "sessions": sessions,
        "counts": {"pane": pane_count, "external": external_count},
        "scannedAt": scanned_at,
        "processScan": true,
        "processScanStatus": {
            "enabled": true,
            "healthy": true,
            "running": true,
            "suspended": false,
            "cwdCacheSize": 0,
            "mode": if cfg!(windows) { "powershell-worker" } else { "ps" },
            "intervalMs": interval,
            "lastSuccessAt": scanned_at,
            "lastSnapshotAt": scanned_at,
            "snapshotAgeMs": 0,
            "stale": false,
            "lastError": Value::Null,
            "lastErrorAt": Value::Null,
            "lastDurationMs": duration,
            "consecutiveFailures": 0,
            "snapshotProcesses": process_count,
        },
        "diagnostics": {
            "durationMs": duration,
            "scanRefreshed": true,
            "snapshotProcesses": process_count,
            "sessionPanes": panes.len(),
            "missingCwdChecked": missing_checked,
            "missingCwdResolved": cwds.len(),
            "recentExcludedPids": 0,
        },
    }))
}
