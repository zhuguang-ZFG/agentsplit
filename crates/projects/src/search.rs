use crate::{ProjectError, ProjectRoot, Result, display_path, ignored, posix};
use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use std::{
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Options {
    pub case_sensitive: bool,
    pub regex: bool,
    pub include: String,
    pub exclude: String,
    pub file_type: String,
    pub offset: usize,
    pub limit: usize,
}
fn patterns(value: &str) -> Result<Vec<String>> {
    let mut patterns = Vec::new();
    for part in value
        .split([',', '\n'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        if part.len() > 300 {
            return Err(ProjectError::new(400, "INVALID_FILTER", "路径过滤模式过长"));
        }
        let pattern = part.trim_start_matches("./").to_string();
        if !patterns.contains(&pattern) {
            patterns.push(pattern);
        }
    }
    if patterns.len() > 30 {
        return Err(ProjectError::new(
            400,
            "INVALID_FILTER",
            "路径过滤模式最多 30 个",
        ));
    }
    Ok(patterns)
}
// Preserve the legacy glob grammar: only *, ** and ? have special meaning.
fn glob(pattern: &str) -> Result<Regex> {
    let mut source = String::from("^");
    if !pattern.contains('/') {
        source.push_str("(?:.*/)?");
    }
    let mut chars = pattern.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            '*' if chars.peek() == Some(&'*') => {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    source.push_str("(?:.*/)?");
                } else {
                    source.push_str(".*");
                }
            }
            '*' => source.push_str("[^/]*"),
            '?' => source.push_str("[^/]"),
            value => source.push_str(&regex::escape(&value.to_string())),
        }
    }
    source.push('$');
    Regex::new(&source).map_err(|error| ProjectError::new(400, "INVALID_FILTER", error.to_string()))
}
pub fn search(root: &Path, query: &str, options: &Options) -> Result<Value> {
    let project = ProjectRoot::open(root)?;
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 200 {
        return Err(ProjectError::new(
            400,
            "INVALID_QUERY",
            "搜索关键词不能为空且最多 200 个字符",
        ));
    }
    let pattern = RegexBuilder::new(&if options.regex {
        query.into()
    } else {
        regex::escape(query)
    })
    .case_insensitive(!options.case_sensitive)
    .size_limit(2 * 1024 * 1024)
    .build()
    .map_err(|error| ProjectError::new(400, "INVALID_REGEX", error.to_string()))?;
    let include = patterns(&options.include)?;
    let exclude = patterns(&options.exclude)?;
    let includes: Vec<_> = include
        .iter()
        .map(|value| glob(value))
        .collect::<Result<_>>()?;
    let excludes: Vec<_> = exclude
        .iter()
        .map(|value| glob(value))
        .collect::<Result<_>>()?;
    let mut types = Vec::new();
    for value in options
        .file_type
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .filter(|value| !value.is_empty())
    {
        let value = value
            .trim_start_matches('*')
            .trim_start_matches('.')
            .to_lowercase();
        if value.is_empty() {
            continue;
        }
        if value.len() > 16
            || !value.as_bytes()[0].is_ascii_alphanumeric()
            || !value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(ProjectError::new(400, "INVALID_TYPE", "文件类型不合法"));
        }
        if !types.contains(&value) {
            types.push(value);
        }
    }
    if types.len() > 20 {
        return Err(ProjectError::new(400, "INVALID_TYPE", "文件类型最多 20 个"));
    }
    let offset = options.offset.min(50000);
    let limit = if options.limit == 0 {
        100
    } else {
        options.limit.clamp(1, 200)
    };
    let needed = offset + limit + 1;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut matches = Vec::new();
    let mut scanned = 0;
    let mut files_seen = 0;
    let mut capped = false;
    let mut walker = ignore::WalkBuilder::new(&project.path);
    walker
        .hidden(false)
        .follow_links(false)
        .require_git(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            entry.depth() == 0
                || !entry.file_type().is_some_and(|kind| kind.is_dir())
                || !ignored(&entry.file_name().to_string_lossy())
        });
    'files: for entry in walker.build().filter_map(std::result::Result::ok) {
        if Instant::now() > deadline {
            return Err(ProjectError::new(504, "SEARCH_TIMEOUT", "搜索超时"));
        }
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        files_seen += 1;
        if files_seen > 50000 {
            capped = true;
            break;
        }
        let Ok(relative) = entry.path().strip_prefix(&project.path) else {
            continue;
        };
        let path = posix(relative);
        let extension = relative
            .extension()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if (!types.is_empty() && !types.contains(&extension))
            || (!includes.is_empty() && !includes.iter().any(|re| re.is_match(&path)))
            || excludes.iter().any(|re| re.is_match(&path))
        {
            continue;
        }
        scanned += 1;
        if pattern.is_match(&path) {
            matches.push(json!({"path":path,"line":null,"text":"","kind":"filename"}));
            if matches.len() >= needed {
                break;
            }
        }
        let Ok(mut file) = project.dir.open(relative) else {
            continue;
        };
        if !file
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() <= 2 * 1024 * 1024)
        {
            continue;
        }
        let mut bytes = Vec::new();
        if Read::by_ref(&mut file)
            .take(2 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .is_err()
            || bytes.contains(&0)
            || bytes.len() > 2 * 1024 * 1024
        {
            continue;
        }
        for (line, text) in String::from_utf8_lossy(&bytes).lines().enumerate() {
            if pattern.is_match(text) {
                matches.push(json!({"path":path,"line":line+1,"text":text.trim().chars().take(240).collect::<String>(),"kind":"content"}));
                if matches.len() >= needed {
                    break 'files;
                }
            }
        }
    }
    let has_more = matches.len() > offset + limit;
    let results: Vec<_> = matches.into_iter().skip(offset).take(limit).collect();
    let next = offset + results.len();
    Ok(
        json!({"projectPath":display_path(&project.path),"query":query,"results":results,"truncated":has_more||capped,
        "hasMore":has_more,"nextOffset":next,"offset":offset,"limit":limit,"filesScanned":scanned,"engine":"rust",
        "filters":{"caseSensitive":options.case_sensitive,"regex":options.regex,"include":include,"exclude":exclude,"type":types}}),
    )
}
