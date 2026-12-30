//! Herdr TOML detection manifests: compiler, evaluator, store and override routes.
use crate::routes::{Output, ok};
use crate::{ApiError, ApiResult, AppState};
use axum::http::Method;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

include!(concat!(env!("OUT_DIR"), "/bundled_manifests.rs"));

const ENGINE_VERSION: f64 = 3.0;
static MANIFEST_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9][a-z0-9._-]{0,60}\.toml$").expect("manifest file"));

#[derive(Clone, Debug, PartialEq, Eq)]
enum RegionKind {
    OscTitle,
    OscProgress,
    WholeRecent,
    AfterLastPromptMarker,
    BeforeCurrentPromptMarker,
    WholeRecentWithoutCurrentPromptMarker,
    CurrentPromptBlockMarker,
    AfterCurrentPromptBlockMarker,
    PromptBoxBody,
    AbovePromptBox,
    LastNonEmptyAbovePromptBox,
    AfterLastHorizontalRule,
    BottomLines(usize),
    BottomNonEmptyLines(usize),
    TopNonEmptyLines(usize),
}

#[derive(Clone, Debug, Default)]
struct Gate {
    all: Vec<Gate>,
    any: Vec<Gate>,
    not: Vec<Gate>,
    contains: Vec<String>,
    regex: Vec<Regex>,
    line_regex: Vec<Regex>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct Rule {
    pub(crate) id: String,
    pub(crate) state: String,
    pub(crate) priority: f64,
    region: RegionKind,
    pub(crate) region_spec: String,
    pub(crate) visible: bool,
    pub(crate) skip_update: bool,
    gate: Gate,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct Manifest {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) min_engine_version: f64,
    pub(crate) updated_at: String,
    pub(crate) aliases: Vec<String>,
    pub(crate) rules: Vec<Rule>,
}

#[derive(Clone, Debug)]
struct ManifestEntry {
    manifest: Manifest,
    file: String,
    custom: bool,
}

fn toml_number(value: Option<&toml::Value>) -> Option<f64> {
    let number = match value? {
        toml::Value::Integer(value) => *value as f64,
        toml::Value::Float(value) => *value,
        toml::Value::String(text) => text.trim().parse::<f64>().ok()?,
        toml::Value::Boolean(value) => f64::from(u8::from(*value)),
        _ => return None,
    };
    number.is_finite().then_some(number)
}

fn js_number_text(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() <= i64::MAX as f64 {
        (value as i64).to_string()
    } else {
        value.to_string()
    }
}

fn parse_region(spec: &str) -> Result<RegionKind, String> {
    let key = spec.trim();
    let fixed = match key {
        "osc_title" => Some(RegionKind::OscTitle),
        "osc_progress" => Some(RegionKind::OscProgress),
        "whole_recent" => Some(RegionKind::WholeRecent),
        "after_last_prompt_marker" => Some(RegionKind::AfterLastPromptMarker),
        "before_current_prompt_marker" => Some(RegionKind::BeforeCurrentPromptMarker),
        "whole_recent_without_current_prompt_marker" => {
            Some(RegionKind::WholeRecentWithoutCurrentPromptMarker)
        }
        "current_prompt_block_marker" => Some(RegionKind::CurrentPromptBlockMarker),
        "after_current_prompt_block_marker" => Some(RegionKind::AfterCurrentPromptBlockMarker),
        "prompt_box_body" => Some(RegionKind::PromptBoxBody),
        "above_prompt_box" => Some(RegionKind::AbovePromptBox),
        "last_non_empty_above_prompt_box" => Some(RegionKind::LastNonEmptyAbovePromptBox),
        "after_last_horizontal_rule" => Some(RegionKind::AfterLastHorizontalRule),
        _ => None,
    };
    if let Some(region) = fixed {
        return Ok(region);
    }
    let counted = |name: &str| -> Option<usize> {
        let rest = key
            .strip_prefix(name)?
            .strip_suffix(')')?
            .strip_prefix('(')?;
        if rest.is_empty()
            || rest.starts_with('0')
            || !rest.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        let count = rest.parse::<usize>().ok()?;
        (count <= 65535).then_some(count)
    };
    if let Some(count) = counted("bottom_lines") {
        return Ok(RegionKind::BottomLines(count));
    }
    if let Some(count) = counted("bottom_non_empty_lines") {
        return Ok(RegionKind::BottomNonEmptyLines(count));
    }
    if let Some(count) = counted("top_non_empty_lines") {
        return Ok(RegionKind::TopNonEmptyLines(count));
    }
    Err(format!("unknown region {}", json!(key)))
}

fn compile_regex(source: &str) -> Result<Regex, String> {
    Regex::new(source).map_err(|error| format!("cannot compile regex {}: {}", json!(source), error))
}

fn compile_gate(raw: Option<&toml::Value>) -> Result<Gate, String> {
    let Some(table) = raw.and_then(toml::Value::as_table) else {
        return Ok(Gate::default());
    };
    let items = |key: &str| -> Vec<&toml::Value> {
        table
            .get(key)
            .and_then(toml::Value::as_array)
            .map(|list| list.iter().collect())
            .unwrap_or_default()
    };
    let mut gate = Gate::default();
    for item in items("all") {
        gate.all.push(compile_gate(Some(item))?);
    }
    for item in items("any") {
        gate.any.push(compile_gate(Some(item))?);
    }
    for item in items("not") {
        gate.not.push(compile_gate(Some(item))?);
    }
    for item in items("contains") {
        if let Some(text) = item.as_str() {
            gate.contains.push(text.to_lowercase());
        }
    }
    for item in items("regex") {
        if let Some(text) = item.as_str() {
            gate.regex.push(compile_regex(text)?);
        }
    }
    for item in items("line_regex") {
        if let Some(text) = item.as_str() {
            gate.line_regex.push(compile_regex(text)?);
        }
    }
    Ok(gate)
}

fn compile_manifest(source: &str, name: &str) -> Result<Manifest, String> {
    let raw: toml::Value = toml::from_str(source).map_err(|error| format!("{name}: {error}"))?;
    let Some(raw_table) = raw.as_table() else {
        return Err(format!("{name}: manifest is not an object"));
    };
    let id = raw_table
        .get("id")
        .and_then(toml::Value::as_str)
        .unwrap_or("")
        .to_string();
    if id.is_empty() {
        return Err(format!("{name}: manifest has no id"));
    }
    let min_engine = toml_number(raw_table.get("min_engine_version"))
        .filter(|value| *value != 0.0)
        .unwrap_or(1.0);
    if min_engine > ENGINE_VERSION {
        return Err(format!(
            "{name}: needs detection engine {}, this is {}",
            js_number_text(min_engine),
            js_number_text(ENGINE_VERSION)
        ));
    }
    let mut rules = Vec::new();
    if let Some(list) = raw_table.get("rules").and_then(toml::Value::as_array) {
        for item in list {
            let Some(table) = item.as_table() else {
                continue;
            };
            let rule_id = table
                .get("id")
                .and_then(toml::Value::as_str)
                .unwrap_or("rule")
                .to_string();
            let state_value = table.get("state");
            let state = match state_value {
                None => "unknown".to_string(),
                Some(toml::Value::String(text)) => text.to_lowercase(),
                Some(other) => {
                    let text = match other {
                        toml::Value::Integer(value) => value.to_string(),
                        toml::Value::Float(value) => js_number_text(*value),
                        toml::Value::Boolean(value) => value.to_string(),
                        _ => other.to_string(),
                    };
                    if !["unknown", "idle", "working", "blocked"].contains(&text.as_str()) {
                        let shown = match other {
                            toml::Value::String(value) => json!(value).to_string(),
                            toml::Value::Integer(value) => value.to_string(),
                            toml::Value::Float(value) => js_number_text(*value),
                            toml::Value::Boolean(value) => value.to_string(),
                            _ => other.to_string(),
                        };
                        return Err(format!("{name}: rule {rule_id} has unknown state {shown}"));
                    }
                    text
                }
            };
            if !["unknown", "idle", "working", "blocked"].contains(&state.as_str()) {
                let shown = state_value.map_or_else(
                    || "\"unknown\"".to_string(),
                    |value| match value {
                        toml::Value::String(text) => json!(text).to_string(),
                        toml::Value::Integer(value) => value.to_string(),
                        toml::Value::Float(value) => js_number_text(*value),
                        toml::Value::Boolean(value) => value.to_string(),
                        _ => value.to_string(),
                    },
                );
                return Err(format!("{name}: rule {rule_id} has unknown state {shown}"));
            }
            let priority = toml_number(table.get("priority"))
                .filter(|value| *value != 0.0)
                .unwrap_or(0.0);
            let region_spec = table
                .get("region")
                .and_then(toml::Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("whole_recent")
                .to_string();
            let region = parse_region(&region_spec)?;
            let visible = match state.as_str() {
                "idle" => table
                    .get("visible_idle")
                    .and_then(toml::Value::as_bool)
                    .unwrap_or(false),
                "working" => table
                    .get("visible_working")
                    .and_then(toml::Value::as_bool)
                    .unwrap_or(false),
                "blocked" => table
                    .get("visible_blocker")
                    .and_then(toml::Value::as_bool)
                    .unwrap_or(false),
                _ => false,
            };
            let skip_update = table
                .get("skip_state_update")
                .and_then(toml::Value::as_bool)
                .unwrap_or(false);
            let gate = compile_gate(Some(item))?;
            rules.push(Rule {
                id: rule_id,
                state,
                priority,
                region,
                region_spec,
                visible,
                skip_update,
                gate,
            });
        }
    }
    let string_field = |key: &str| {
        raw_table
            .get(key)
            .and_then(toml::Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let aliases = raw_table
        .get("aliases")
        .and_then(toml::Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(toml::Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(Manifest {
        id,
        name: name.to_string(),
        version: string_field("version"),
        min_engine_version: min_engine,
        updated_at: string_field("updated_at"),
        aliases,
        rules,
    })
}

fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = normalized.split('\n').map(str::to_string).collect();
    if lines.len() > 1 && lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    lines
}

fn is_horizontal_rule(line: &str) -> bool {
    let trimmed = line.trim();
    let count = trimmed.chars().take_while(|ch| *ch == '─').count();
    if count == 0 {
        return false;
    }
    let suffix = trimmed.chars().skip(count).collect::<String>();
    suffix.trim_start().is_empty() || count >= 3
}

fn prompt_line(line: &str) -> bool {
    line == "›" || line.starts_with("› ")
}

fn block_marker_line(line: &str) -> bool {
    line.starts_with('•') || line.starts_with('■') || line.starts_with('✗') || line.starts_with('✓')
}

fn current_prompt_index(lines: &[String]) -> Option<usize> {
    let mut found = None;
    for (index, line) in lines.iter().enumerate().rev() {
        if prompt_line(line) {
            found = Some(index);
            break;
        }
    }
    let index = found?;
    for line in lines.iter().skip(index + 1) {
        if block_marker_line(line) {
            return None;
        }
    }
    Some(index)
}

fn prompt_box_top(lines: &[String]) -> Option<usize> {
    let mut seen = 0usize;
    for (index, line) in lines.iter().enumerate().rev() {
        if is_horizontal_rule(line) {
            seen += 1;
            if seen == 2 {
                return Some(index);
            }
        }
    }
    None
}

fn last_non_empty_line(text: &str) -> String {
    for line in split_lines(text).into_iter().rev() {
        if !line.trim().is_empty() {
            return line;
        }
    }
    String::new()
}

fn join_from(lines: &[String], index: usize) -> String {
    if index >= lines.len() {
        String::new()
    } else {
        lines[index..].join("\n")
    }
}

fn region_text(region: &RegionKind, screen: &str, title: &str, progress: &str) -> String {
    let lines = split_lines(screen);
    match region {
        RegionKind::OscTitle => title.to_string(),
        RegionKind::OscProgress => progress.to_string(),
        RegionKind::WholeRecent => screen.to_string(),
        RegionKind::BottomLines(count) => join_from(&lines, lines.len().saturating_sub(*count)),
        RegionKind::BottomNonEmptyLines(count) => {
            let mut last_start: Option<usize> = None;
            let mut seen = 0usize;
            for (index, line) in lines.iter().enumerate().rev() {
                if seen >= *count {
                    break;
                }
                if !line.trim().is_empty() {
                    last_start = Some(index);
                    seen += 1;
                }
            }
            last_start.map_or_else(String::new, |index| join_from(&lines, index))
        }
        RegionKind::TopNonEmptyLines(count) => {
            let mut end: Option<usize> = None;
            let mut seen = 0usize;
            for (index, line) in lines.iter().enumerate() {
                if seen >= *count {
                    break;
                }
                if !line.trim().is_empty() {
                    end = Some(index);
                    seen += 1;
                }
            }
            end.map_or_else(String::new, |index| lines[..=index].join("\n"))
        }
        RegionKind::AfterLastPromptMarker => {
            let mut index = None;
            for (position, line) in lines.iter().enumerate().rev() {
                if prompt_line(line) {
                    index = Some(position);
                    break;
                }
            }
            index.map_or_else(
                || screen.to_string(),
                |position| join_from(&lines, position + 1),
            )
        }
        RegionKind::BeforeCurrentPromptMarker => current_prompt_index(&lines).map_or_else(
            || screen.to_string(),
            |position| lines[..position].join("\n"),
        ),
        RegionKind::WholeRecentWithoutCurrentPromptMarker => {
            if current_prompt_index(&lines).is_none() {
                screen.to_string()
            } else {
                String::new()
            }
        }
        RegionKind::CurrentPromptBlockMarker => {
            let Some(prompt) = current_prompt_index(&lines) else {
                return String::new();
            };
            for line in lines[..prompt].iter().rev() {
                if block_marker_line(line) {
                    return line.clone();
                }
            }
            String::new()
        }
        RegionKind::AfterCurrentPromptBlockMarker => {
            let Some(prompt) = current_prompt_index(&lines) else {
                return String::new();
            };
            for index in (0..prompt).rev() {
                if block_marker_line(&lines[index]) {
                    return join_from(&lines, index);
                }
            }
            String::new()
        }
        RegionKind::PromptBoxBody => {
            let Some(top) = prompt_box_top(&lines) else {
                return String::new();
            };
            let mut end = lines.len();
            for (index, line) in lines.iter().enumerate().skip(top + 1) {
                if is_horizontal_rule(line) {
                    end = index;
                    break;
                }
            }
            lines[top + 1..end].join("\n")
        }
        RegionKind::AbovePromptBox => {
            prompt_box_top(&lines).map_or_else(|| screen.to_string(), |top| lines[..top].join("\n"))
        }
        RegionKind::LastNonEmptyAbovePromptBox => {
            let text = prompt_box_top(&lines)
                .map_or_else(|| screen.to_string(), |top| lines[..top].join("\n"));
            last_non_empty_line(&text)
        }
        RegionKind::AfterLastHorizontalRule => {
            let mut index = None;
            for (position, line) in lines.iter().enumerate().rev() {
                if is_horizontal_rule(line) {
                    index = Some(position);
                    break;
                }
            }
            index.map_or_else(
                || screen.to_string(),
                |position| join_from(&lines, position + 1),
            )
        }
    }
}

fn gate_matches(gate: &Gate, text: &str) -> bool {
    let lower = text.to_lowercase();
    for needle in &gate.contains {
        if !lower.contains(needle) {
            return false;
        }
    }
    for regex in &gate.regex {
        if !regex.is_match(text) {
            return false;
        }
    }
    if !gate.line_regex.is_empty() {
        let lines = if text.is_empty() {
            Vec::new()
        } else {
            text.replace("\r\n", "\n")
                .replace('\r', "\n")
                .split('\n')
                .map(str::to_string)
                .collect()
        };
        for regex in &gate.line_regex {
            if !lines.iter().any(|line| regex.is_match(line)) {
                return false;
            }
        }
    }
    for sub in &gate.all {
        if !gate_matches(sub, text) {
            return false;
        }
    }
    if !gate.any.is_empty() && !gate.any.iter().any(|sub| gate_matches(sub, text)) {
        return false;
    }
    for sub in &gate.not {
        if gate_matches(sub, text) {
            return false;
        }
    }
    true
}

pub(crate) fn detect_state(
    manifest: &Manifest,
    screen: &str,
    title: &str,
    progress: &str,
) -> Value {
    let mut best: Option<&Rule> = None;
    for rule in &manifest.rules {
        if best.is_some_and(|current| current.priority >= rule.priority) {
            continue;
        }
        let text = region_text(&rule.region, screen, title, progress);
        if gate_matches(&rule.gate, &text) {
            best = Some(rule);
        }
    }
    match best {
        Some(rule) => json!({
            "state": rule.state,
            "visible": rule.visible,
            "skipUpdate": rule.skip_update,
            "rule": rule.id,
        }),
        None => json!({
            "state": "idle",
            "visible": false,
            "skipUpdate": false,
            "rule": Value::Null,
        }),
    }
}

fn base_name(raw: &str) -> String {
    raw.rsplit(['/', '\\']).next().unwrap_or(raw).to_string()
}

fn bundled_dir_display() -> String {
    let raw = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../manifests/herdr");
    let resolved = raw.canonicalize().unwrap_or(raw);
    crate::state::display_path(&resolved)
}

fn read_toml_names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            let lower = name.to_ascii_lowercase();
            lower.ends_with(".toml") && lower != "index.toml"
        })
        .collect();
    names.sort();
    names
}

struct ManifestStore {
    by_file: BTreeMap<String, ManifestEntry>,
    errors: Vec<String>,
}

fn load_store(override_dir: &Path) -> ManifestStore {
    let mut store = ManifestStore {
        by_file: BTreeMap::new(),
        errors: Vec::new(),
    };
    for (name, source) in BUNDLED_MANIFESTS {
        match compile_manifest(source, name) {
            Ok(manifest) => {
                store.by_file.insert(
                    name.to_ascii_lowercase(),
                    ManifestEntry {
                        manifest,
                        file: (*name).to_string(),
                        custom: false,
                    },
                );
            }
            Err(error) => store.errors.push(format!("manifest {name}: {error}")),
        }
    }
    if override_dir.exists() {
        match fs::read_dir(override_dir) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    if !entry
                        .file_type()
                        .map(|kind| kind.is_file())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let Ok(name) = entry.file_name().into_string() else {
                        continue;
                    };
                    let lower = name.to_ascii_lowercase();
                    if !lower.ends_with(".toml") || lower == "index.toml" {
                        continue;
                    }
                    let file_path = override_dir.join(&name);
                    let source = match fs::read_to_string(&file_path) {
                        Ok(source) => source,
                        Err(error) => {
                            store
                                .errors
                                .push(format!("manifest {name} (override): {error}"));
                            continue;
                        }
                    };
                    match compile_manifest(&source, &name) {
                        Ok(manifest) => {
                            store.by_file.insert(
                                lower,
                                ManifestEntry {
                                    manifest,
                                    file: name,
                                    custom: true,
                                },
                            );
                        }
                        Err(error) => store
                            .errors
                            .push(format!("manifest {name} (override): {error}")),
                    }
                }
            }
            Err(error) => store.errors.push(format!(
                "cannot read manifests dir {}: {error}",
                override_dir.display()
            )),
        }
    }
    store
}

fn get_by_file(
    store: &mut ManifestStore,
    raw_file: &str,
    override_dir: &Path,
) -> Option<ManifestEntry> {
    if raw_file.is_empty() {
        return None;
    }
    let path = Path::new(raw_file);
    if path.is_absolute() {
        if !path.exists() {
            return None;
        }
        let name = base_name(raw_file);
        let source = fs::read_to_string(path).ok()?;
        return match compile_manifest(&source, &name) {
            Ok(manifest) => Some(ManifestEntry {
                manifest,
                file: name,
                custom: false,
            }),
            Err(error) => {
                store.errors.push(format!("manifest {raw_file}: {error}"));
                None
            }
        };
    }
    let key = base_name(raw_file).to_ascii_lowercase();
    if let Some(entry) = store.by_file.get(&key) {
        return Some(entry.clone());
    }
    let candidate = override_dir.join(&key);
    if candidate.exists() {
        let source = fs::read_to_string(&candidate).ok()?;
        return match compile_manifest(&source, &key) {
            Ok(manifest) => {
                let entry = ManifestEntry {
                    manifest,
                    file: key.clone(),
                    custom: true,
                };
                store.by_file.insert(key, entry.clone());
                Some(entry)
            }
            Err(error) => {
                store.errors.push(format!("manifest {key}: {error}"));
                None
            }
        };
    }
    None
}

fn attach_adapters(
    store: &mut ManifestStore,
    override_dir: &Path,
    adapters: &[Value],
) -> BTreeMap<String, ManifestEntry> {
    let mut attached = BTreeMap::new();
    for adapter in adapters {
        let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
        let mut file = adapter
            .get("manifest")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if file.is_none() {
            let candidate = format!("{}.toml", id.to_lowercase());
            if store
                .by_file
                .get(&candidate)
                .is_some_and(|entry| entry.custom)
            {
                file = Some(candidate);
            }
        }
        let Some(file) = file else {
            continue;
        };
        match get_by_file(store, &file, override_dir) {
            Some(entry) => {
                attached.insert(id.to_string(), entry);
            }
            None => store
                .errors
                .push(format!("adapter {id}: manifest {file} not found")),
        }
    }
    attached
}

fn catalog_adapters(state: &AppState) -> Vec<Value> {
    state.catalog()["adapters"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn manifest_status(state: &AppState) -> Value {
    let override_dir = state.config.home.join("manifests");
    let bundled: Vec<String> = BUNDLED_MANIFESTS
        .iter()
        .map(|(name, _)| (*name).to_string())
        .collect();
    let mut overrides: Vec<String> = read_toml_names(&override_dir)
        .into_iter()
        .map(|name| name.to_lowercase())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    overrides.sort();
    let mut store = load_store(&override_dir);
    let adapters = catalog_adapters(state);
    let attached = attach_adapters(&mut store, &override_dir, &adapters);
    let mut out = Vec::new();
    for adapter in &adapters {
        let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
        let base_manifest = adapter
            .get("manifest")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        let has_drop_in = overrides.contains(&format!("{}.toml", id.to_lowercase()));
        if base_manifest.is_none() && !has_drop_in {
            continue;
        }
        let entry = attached.get(id);
        let manifest_name = entry
            .map(|entry| entry.file.clone())
            .or_else(|| base_manifest.map(str::to_string));
        let version = entry
            .map(|entry| entry.manifest.version.clone())
            .filter(|value| !value.is_empty())
            .map(Value::String)
            .unwrap_or(Value::Null);
        let source = match entry {
            Some(entry) if entry.custom => "override",
            Some(_) => "bundled",
            None => "missing",
        };
        let has_override = manifest_name
            .as_ref()
            .is_some_and(|name| overrides.contains(&name.to_lowercase()));
        out.push(json!({
            "id": id,
            "manifest": manifest_name,
            "version": version,
            "source": source,
            "hasOverride": has_override,
        }));
    }
    json!({
        "bundledDir": bundled_dir_display(),
        "overrideDir": crate::state::display_path(&override_dir),
        "bundled": bundled,
        "overrides": overrides,
        "adapters": out,
    })
}

fn manifest_version_map(home: &Path, catalog: &Value) -> HashMap<String, Value> {
    let override_dir = home.join("manifests");
    let mut store = load_store(&override_dir);
    let adapters = catalog["adapters"].as_array().cloned().unwrap_or_default();
    let attached = attach_adapters(&mut store, &override_dir, &adapters);
    let mut map = HashMap::new();
    for (id, entry) in attached {
        let version = if entry.manifest.version.is_empty() {
            Value::Null
        } else {
            json!(entry.manifest.version)
        };
        map.insert(id, version);
    }
    map
}

pub(crate) fn adapter_manifests(home: &Path, catalog: &Value) -> HashMap<String, Manifest> {
    let override_dir = home.join("manifests");
    let mut store = load_store(&override_dir);
    let adapters = catalog["adapters"].as_array().cloned().unwrap_or_default();
    attach_adapters(&mut store, &override_dir, &adapters)
        .into_iter()
        .map(|(id, entry)| (id, entry.manifest))
        .collect()
}

pub(crate) fn initial_manifest_versions(home: &Path, catalog: &Value) -> HashMap<String, Value> {
    manifest_version_map(home, catalog)
}

fn verify_files(body: &Value) -> ApiResult<Vec<Value>> {
    let files = body
        .get("files")
        .and_then(Value::as_array)
        .filter(|files| !files.is_empty())
        .ok_or_else(|| ApiError::new(400, "INVALID_ARGUMENTS", "请提供待验证的清单文件"))?;
    if files.len() > 40 {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "一次最多验证 40 个清单文件",
        ));
    }
    let mut verified = Vec::new();
    for entry in files {
        let name = base_name(entry.get("name").and_then(Value::as_str).unwrap_or(""));
        if !MANIFEST_FILE_RE.is_match(&name) {
            verified.push(json!({
                "name": name,
                "ok": false,
                "error": "清单文件名不合法",
            }));
            continue;
        }
        let source = match entry.get("toml") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        };
        match compile_manifest(&source, &name) {
            Ok(manifest) => verified.push(json!({
                "name": name,
                "ok": true,
                "version": if manifest.version.is_empty() { Value::Null } else { json!(manifest.version) },
                "rules": manifest.rules.len(),
                "engine": Value::Null,
            })),
            Err(error) => verified.push(json!({
                "name": name,
                "ok": false,
                "error": error,
            })),
        }
    }
    Ok(verified)
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn normalize_override_text(source: &str) -> String {
    let mut out = String::with_capacity(source.len() + 1);
    let mut chars = source.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out.push('\n');
    out
}

fn write_overrides(config_dir: &Path, files: &[(String, String)]) -> ApiResult<Vec<String>> {
    let dir = config_dir.join("manifests");
    fs::create_dir_all(&dir)
        .map_err(|error| ApiError::new(500, "MANIFEST_WRITE_FAILED", error.to_string()))?;
    let mut written = Vec::new();
    for (name, source) in files {
        let target = dir.join(name);
        if target.exists() {
            let backup = dir.join(format!("{name}.bak-{}", now_ms()));
            let _ = fs::copy(&target, backup);
        }
        let tmp = dir.join(format!("{name}.tmp-{}", std::process::id()));
        fs::write(&tmp, normalize_override_text(source))
            .map_err(|error| ApiError::new(500, "MANIFEST_WRITE_FAILED", error.to_string()))?;
        fs::rename(&tmp, &target)
            .map_err(|error| ApiError::new(500, "MANIFEST_WRITE_FAILED", error.to_string()))?;
        written.push(name.clone());
    }
    Ok(written)
}

fn reload_manifests(state: &AppState) -> Value {
    let override_dir = state.config.home.join("manifests");
    let mut store = load_store(&override_dir);
    let adapters = catalog_adapters(state);
    let attached = attach_adapters(&mut store, &override_dir, &adapters);
    let mut versions = HashMap::new();
    for (id, entry) in attached {
        let version = if entry.manifest.version.is_empty() {
            Value::Null
        } else {
            json!(entry.manifest.version)
        };
        versions.insert(id, version);
    }
    if let Ok(mut map) = state.manifest_versions.lock() {
        *map = versions;
    }
    json!({
        "errors": store.errors,
        "loaded": store.by_file.len(),
    })
}

fn update_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let verified = verify_files(body)?;
    let failed: Vec<&Value> = verified
        .iter()
        .filter(|file| file.get("ok") != Some(&Value::Bool(true)))
        .collect();
    if !failed.is_empty() {
        let detail = failed
            .iter()
            .map(|file| {
                format!(
                    "{}: {}",
                    file.get("name").and_then(Value::as_str).unwrap_or(""),
                    file.get("error").and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("；");
        return Err(ApiError::new(
            400,
            "MANIFEST_VERIFY_FAILED",
            format!("清单校验失败：{detail}"),
        ));
    }
    if body.get("apply") != Some(&Value::Bool(true)) {
        return Ok(json!({"applied": false, "verified": verified}));
    }
    let raw_files = body
        .get("files")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut writes = Vec::new();
    for (index, file) in verified.iter().enumerate() {
        let name = file
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let source = raw_files
            .get(index)
            .and_then(|entry| entry.get("toml"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        writes.push((name, source));
    }
    let written = write_overrides(&state.config.home, &writes)?;
    let reload = reload_manifests(state);
    Ok(json!({
        "applied": true,
        "written": written,
        "verified": verified,
        "reload": reload,
    }))
}

fn remove_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let names: Vec<String> = body
        .get("names")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|value| match value {
            Value::String(text) => text.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        })
        .map(|value| base_name(&value))
        .filter(|name| MANIFEST_FILE_RE.is_match(name))
        .collect();
    if names.is_empty() {
        return Err(ApiError::new(
            400,
            "INVALID_ARGUMENTS",
            "请选择要移除的清单覆盖",
        ));
    }
    let dir = state.config.home.join("manifests");
    let mut removed = Vec::new();
    for name in names {
        let target = dir.join(&name);
        if !target.exists() || fs::remove_file(&target).is_ok() {
            removed.push(name);
        }
    }
    let reload = reload_manifests(state);
    Ok(json!({"removed": removed, "reload": reload}))
}

pub(crate) fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    body: &Value,
) -> Option<ApiResult<Output>> {
    let result = match path {
        "/api/adapters/manifests" => {
            if method != Method::GET {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                Ok(manifest_status(state))
            }
        }
        "/api/adapters/manifests/verify" => {
            if method != Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                verify_files(body).map(|files| {
                    let ok = files
                        .iter()
                        .all(|file| file.get("ok") == Some(&Value::Bool(true)));
                    json!({"ok": ok, "files": files})
                })
            }
        }
        "/api/adapters/manifests/update" => {
            if method != Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                update_route(state, body)
            }
        }
        "/api/adapters/manifests/remove" => {
            if method != Method::POST {
                Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"))
            } else {
                remove_route(state, body)
            }
        }
        _ => return None,
    };
    Some(result.map(ok))
}
