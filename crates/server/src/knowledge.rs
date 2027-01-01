//! Personal Markdown knowledge base. All document IO stays inside a directory capability.
use crate::{
    ApiError, ApiResult, AppState,
    routes::{Query, text},
    state::display_path,
};
use axum::http::Method;
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MAX_BYTES: usize = 256 * 1024;
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn invalid(message: &str) -> ApiError {
    ApiError::invalid(message)
}
fn relative(raw: &str) -> ApiResult<String> {
    let path = raw.replace('\\', "/");
    if path.len() > 2048
        || path.split('/').any(|p| {
            p.is_empty()
                || p.starts_with('.')
                || p.ends_with(['.', ' '])
                || p.chars().any(|c| c.is_control() || "<>:\"|?*".contains(c))
                || {
                    let stem = p.split('.').next().unwrap_or("").to_ascii_lowercase();
                    ["con", "prn", "aux", "nul"].contains(&stem.as_str())
                        || ((stem.starts_with("com") || stem.starts_with("lpt"))
                            && stem.len() == 4
                            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
                }
        })
    {
        return Err(invalid("知识文档路径无效"));
    }
    let ext = Path::new(&path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !ext.eq_ignore_ascii_case("md") && !ext.eq_ignore_ascii_case("markdown") {
        return Err(invalid("仅支持 Markdown 文档"));
    }
    Ok(path)
}
fn read_bytes(dir: &Dir, path: &str) -> ApiResult<Vec<u8>> {
    let meta = dir
        .symlink_metadata(path)
        .map_err(|_| ApiError::not_found())?;
    if meta.is_symlink() || !meta.is_file() {
        return Err(invalid("知识文档必须是普通文件"));
    }
    let mut file = dir.open(path)?;
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Err(invalid("知识文档超过 256KB，未读取"));
    }
    if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        return Err(invalid("知识文档必须是 UTF-8 文本"));
    }
    Ok(bytes)
}
fn parent(dir: &Dir, path: &str) -> ApiResult<()> {
    if let Some(parent) = Path::new(path).parent()
        && !parent.as_os_str().is_empty()
    {
        dir.create_dir_all(parent)?;
    }
    Ok(())
}
fn write_atomic(dir: &Dir, path: &str, bytes: &[u8]) -> ApiResult<()> {
    parent(dir, path)?;
    let temporary = Path::new(path)
        .with_file_name(format!(".agentsplit-{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> ApiResult<()> {
        let mut file = dir.open_with(&temporary, &options)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        dir.rename(&temporary, dir, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = dir.remove_file(&temporary);
    }
    result
}
fn scalar(value: &str) -> String {
    value.trim().trim_matches(['\'', '"']).trim().into()
}
fn count_words(text: &str) -> usize {
    let latin = {
        let mut count = 0usize;
        let mut in_word = false;
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            let is_word = ch.is_ascii_alphanumeric() || ch == '_';
            if is_word {
                if !in_word {
                    count += 1;
                    in_word = true;
                }
                continue;
            }
            if in_word
                && matches!(ch, '\'' | '’' | '-')
                && chars
                    .peek()
                    .is_some_and(|next| next.is_ascii_alphanumeric() || *next == '_')
            {
                continue;
            }
            in_word = false;
        }
        count
    };
    let cjk = text
        .chars()
        .filter(|c| ('\u{3400}'..='\u{9fff}').contains(c) || ('\u{f900}'..='\u{faff}').contains(c))
        .count();
    latin + cjk
}

fn document(dir: &Dir, root: &Path, path: &str, max: usize) -> ApiResult<Value> {
    let bytes = read_bytes(dir, path)?;
    let raw = std::str::from_utf8(&bytes).unwrap();
    let normalized = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut meta = BTreeMap::new();
    let mut body = normalized.as_str();
    let mut tags = Vec::new();
    if let Some(front) = normalized.strip_prefix("---\n")
        && let Some((header, rest)) = front.split_once("\n---")
    {
        body = rest.trim_start_matches('\n');
        let mut list = String::new();
        for line in header.lines() {
            if let Some(item) = line.trim().strip_prefix("- ") {
                if ["tags", "keywords"].contains(&list.as_str()) {
                    let value = scalar(item);
                    if !value.is_empty() {
                        tags.push(value);
                    }
                }
                continue;
            }
            if let Some((key, value)) = line.split_once(':') {
                let key = key.trim().to_lowercase();
                list = key.clone();
                meta.insert(key, value.trim().to_string());
            }
        }
    }
    for key in ["tags", "keywords"] {
        if let Some(raw) = meta.get(key) {
            tags.extend(
                raw.trim_matches(['[', ']'])
                    .split([',', '\n'])
                    .map(scalar)
                    .filter(|s| !s.is_empty()),
            );
        }
    }
    let mut seen = std::collections::HashSet::new();
    tags.retain(|s| {
        let key = s.to_lowercase();
        if key.is_empty() || !seen.insert(key) {
            return false;
        }
        true
    });
    tags.truncate(20);
    let mut headings = Vec::new();
    let mut prose = Vec::new();
    let mut fence: Option<String> = None;
    for line in body.lines() {
        let trimmed_start = line.trim_start();
        let marker = if trimmed_start.starts_with("```") {
            Some("```")
        } else if trimmed_start.starts_with("~~~") {
            Some("~~~")
        } else {
            None
        };
        if let Some(marker) = marker {
            match &fence {
                Some(open) if trimmed_start.starts_with(open.as_str()) => fence = None,
                Some(_) => {}
                None => fence = Some(marker.to_string()),
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let level = line.bytes().take_while(|b| *b == b'#').count();
        if (1..=6).contains(&level) && line.as_bytes().get(level) == Some(&b' ') {
            let text = line[level + 1..]
                .trim()
                .trim_end_matches('#')
                .trim()
                .to_string();
            if !text.is_empty() {
                headings.push(json!({"level":level,"text":text}));
            }
        } else if !line.trim().is_empty() {
            prose.push(line.trim());
        }
    }
    let title = meta
        .get("title")
        .map(|s| scalar(s))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headings
                .iter()
                .find(|h| h["level"] == 1)
                .and_then(|h| h["text"].as_str().map(str::to_string))
        })
        .unwrap_or_else(|| {
            Path::new(path)
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        });
    let explicit = meta
        .get("summary")
        .or_else(|| meta.get("description"))
        .map(|s| scalar(s))
        .filter(|s| !s.is_empty());
    let metadata = dir.metadata(path)?;
    let mtime = metadata
        .modified()
        .ok()
        .map(|t| chrono::DateTime::<chrono::Utc>::from(t.into_std()))
        .unwrap_or_else(chrono::Utc::now);
    let content = body.trim_end();
    let limit = max.clamp(500, 60000);
    let body_truncated = content.chars().count() > limit;
    let raw_truncated = raw.chars().count() > limit;
    let truncated = body_truncated || raw_truncated;
    let folder = path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let summary = explicit.clone().unwrap_or_else(|| {
        prose
            .first()
            .map(|line| line.chars().take(260).collect())
            .unwrap_or_default()
    });
    let content_out = if body_truncated {
        format!("{}\n…", content.chars().take(limit).collect::<String>())
    } else {
        content.to_string()
    };
    Ok(json!({
        "knowledgeDir": display_path(root),
        "path": path,
        "title": title,
        "tags": tags,
        "scope": meta.get("scope").map(|s|scalar(s)).filter(|s|!s.is_empty()).unwrap_or_else(||"personal".into()),
        "summary": summary,
        "summaryExplicit": explicit.is_some(),
        "updatedAt": meta.get("updatedat").or_else(||meta.get("updated")).or_else(||meta.get("date")).cloned().unwrap_or_else(||mtime.to_rfc3339_opts(chrono::SecondsFormat::Millis,true)),
        "mtimeMs": mtime.timestamp_millis(),
        "size": bytes.len(),
        "folder": folder,
        "headings": headings.into_iter().take(100).collect::<Vec<_>>(),
        "wordCount": count_words(content),
        "charCount": content.chars().count(),
        "hash": hash(&bytes),
        "truncated": truncated,
        "markdown": if raw_truncated { Value::Null } else { json!(raw) },
        "content": content_out
    }))
}
fn history_file(root: &Path, path: &str) -> String {
    format!(
        "knowledge-history/{}.json",
        hash(
            serde_json::to_string(&json!([display_path(root), path]))
                .unwrap()
                .as_bytes()
        )
    )
}
fn versions(home: &Path, root: &Path, path: &str) -> ApiResult<Vec<Value>> {
    let file = home.join(history_file(root, path));
    match std::fs::File::open(file) {
        Ok(file) => {
            let mut raw = Vec::new();
            file.take((MAX_BYTES * 5 + 4096) as u64)
                .read_to_end(&mut raw)?;
            serde_json::from_slice(&raw)
                .map_err(|_| ApiError::new(500, "STORE_CORRUPT", "知识库历史文件无效"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}
fn search(dir: Option<&Dir>, root: &Path, query: &Query) -> ApiResult<Value> {
    let q = |k: &str| query.get(k).map(String::as_str).unwrap_or("");
    let terms = q("q").to_lowercase();
    if terms.chars().count() > 300 {
        return Err(invalid("搜索词过长"));
    }
    let sort = if q("sort").is_empty() {
        "auto"
    } else {
        q("sort")
    };
    if !["auto", "relevance", "updated", "title", "path"].contains(&sort) {
        return Err(invalid("排序方式无效"));
    }
    let offset = q("offset").parse::<usize>().unwrap_or(0);
    let limit = q("limit").parse::<usize>().unwrap_or(20).clamp(1, 100);
    let mut docs = Vec::new();
    let (mut skipped, mut total_bytes, mut truncated) = (0, 0, false);
    if let Some(dir) = dir {
        let mut walker = ignore::WalkBuilder::new(root);
        walker
            .hidden(true)
            .git_ignore(false)
            .git_exclude(false)
            .git_global(false)
            .follow_links(false)
            .max_depth(Some(7))
            .filter_entry(|e| e.file_name() != "node_modules");
        for entry in walker.build() {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            let path = entry
                .path()
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if relative(&path).is_err() {
                continue;
            }
            if docs.len() >= 500 || total_bytes >= 32 * 1024 * 1024 {
                truncated = true;
                break;
            }
            match document(dir, root, &path, 60000) {
                Ok(doc) => {
                    total_bytes += doc["size"].as_u64().unwrap_or(0) as usize;
                    docs.push(doc);
                }
                Err(_) => skipped += 1,
            }
        }
    }
    let total = docs.len();
    let mut facets = json!({});
    for (field, key) in [("tags", "tags"), ("folder", "folders"), ("scope", "scopes")] {
        let mut counts = BTreeMap::<String, usize>::new();
        for doc in &docs {
            if field == "tags" {
                if let Some(tags) = doc[field].as_array() {
                    for tag in tags {
                        if let Some(s) = tag.as_str().filter(|s| !s.is_empty()) {
                            *counts.entry(s.into()).or_default() += 1;
                        }
                    }
                }
            } else if let Some(s) = doc[field].as_str().filter(|s| !s.is_empty()) {
                *counts.entry(s.into()).or_default() += 1;
            }
        }
        let mut entries: Vec<_> = counts
            .into_iter()
            .map(|(value, count)| json!({"value":value,"count":count}))
            .collect();
        entries.sort_by(|a, b| {
            b["count"]
                .as_u64()
                .cmp(&a["count"].as_u64())
                .then_with(|| a["value"].as_str().cmp(&b["value"].as_str()))
        });
        facets[key] = json!(entries);
    }
    docs.retain(|doc| {
        (q("tag").is_empty()
            || doc["tags"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t.as_str().is_some_and(|s| s.eq_ignore_ascii_case(q("tag")))))
            && (q("scope").is_empty()
                || doc["scope"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case(q("scope"))))
            && (q("folder").is_empty()
                || doc["folder"] == q("folder")
                || doc["folder"]
                    .as_str()
                    .is_some_and(|s| s.starts_with(&format!("{}/", q("folder")))))
    });
    let words: Vec<_> = terms.split_whitespace().collect();
    let mut ranked: Vec<_> = docs
        .into_iter()
        .filter_map(|mut doc| {
            let haystack = format!(
                "{} {} {} {}",
                doc["title"], doc["summary"], doc["tags"], doc["content"]
            )
            .to_lowercase();
            let score = words.iter().filter(|s| haystack.contains(**s)).count();
            if !words.is_empty() && score == 0 {
                return None;
            }
            doc["score"] = json!(score);
            Some(doc)
        })
        .collect();
    ranked.sort_by(|a, b| {
        match sort {
            "title" => a["title"].as_str().cmp(&b["title"].as_str()),
            "path" => a["path"].as_str().cmp(&b["path"].as_str()),
            "relevance" => b["score"].as_u64().cmp(&a["score"].as_u64()),
            "auto" if !words.is_empty() => b["score"].as_u64().cmp(&a["score"].as_u64()),
            _ => b["mtimeMs"].as_i64().cmp(&a["mtimeMs"].as_i64()),
        }
        .then_with(|| a["path"].as_str().cmp(&b["path"].as_str()))
    });
    let matched = ranked.len();
    let selected: Vec<_> = ranked
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|mut doc| {
            let snippet = doc["content"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(260)
                .collect::<String>();
            doc["snippet"] = json!(snippet);
            for key in ["markdown", "content", "hash"] {
                doc.as_object_mut().unwrap().remove(key);
            }
            doc
        })
        .collect();
    let has_more = offset.saturating_add(selected.len()) < matched;
    Ok(
        json!({"knowledgeDir":display_path(root),"exists":dir.is_some(),"total":total,"matched":matched,"returned":selected.len(),"offset":offset,"limit":limit,"hasMore":has_more,"nextOffset":if has_more{json!(offset+selected.len())}else{Value::Null},"truncated":truncated||has_more,"skipped":skipped,"facets":facets,"documents":selected}),
    )
}
/// Create a new knowledge document without overwriting an existing file.
pub(crate) fn create_document(home: &Path, rel_path: &str, content: &str) -> ApiResult<()> {
    let root = std::env::var_os("AGENTSPLIT_KNOWLEDGE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("knowledge"));
    let path = relative(rel_path)?;
    if content.len() > MAX_BYTES || content.contains('\0') {
        return Err(invalid("知识文档内容无效或超过 256KB"));
    }
    std::fs::create_dir_all(&root)?;
    let root = root.canonicalize().map_err(|_| ApiError::not_found())?;
    let dir = Dir::open_ambient_dir(&root, ambient_authority())?;
    parent(&dir, &path)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = dir.open_with(&path, &options).map_err(|error| {
        if error.kind() == std::io::ErrorKind::AlreadyExists {
            ApiError::new(409, "KNOWLEDGE_EXISTS", "知识文档已存在")
        } else {
            error.into()
        }
    })?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    Ok(())
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    route: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let root = std::env::var_os("AGENTSPLIT_KNOWLEDGE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| state.config.home.join("knowledge"));
    let home = state.config.home.clone();
    let (method, route, query, body) = (
        method.clone(),
        route.to_string(),
        query.clone(),
        body.clone(),
    );
    tokio::task::spawn_blocking(move||->ApiResult<Value>{
        let q=|k:&str|query.get(k).map(String::as_str).unwrap_or("");
        if route == "/api/knowledge" {
            if method != Method::GET {
                return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的方法"));
            }
            if !root.exists() { return search(None, &root, &query); }
            let root = root.canonicalize()?;
            let dir = Dir::open_ambient_dir(&root, ambient_authority())?;
            return search(Some(&dir), &root, &query);
        }
        let valid=matches!((method.as_str(),route.as_str()),("GET"|"POST"|"PUT"|"DELETE","/api/knowledge/doc")|("POST","/api/knowledge/doc/move"|"/api/knowledge/history"));
        if !valid{return Err(ApiError::new(405,"METHOD_NOT_ALLOWED","不支持的方法"));}
        let path=relative(if method==Method::GET||method==Method::DELETE{q("path")}else{text(&body,"path")?.unwrap_or("")})?;
        if method==Method::POST&&route=="/api/knowledge/doc"{std::fs::create_dir_all(&root)?;}
        let root=root.canonicalize().map_err(|_|ApiError::not_found())?;let dir=Dir::open_ambient_dir(&root,ambient_authority())?;
        if method==Method::GET{return document(&dir,&root,&path,q("maxChars").parse().unwrap_or(60000));}
        let mut options=OpenOptions::new();options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]{use cap_std::fs::OpenOptionsExt;options.mode(0o600);}
        let lock=dir.open_with(".agentsplit-write-lock",&options)?.into_std();lock.lock()?;
        let create=method==Method::POST&&route=="/api/knowledge/doc";
        if route=="/api/knowledge/history"{
            document(&dir,&root,&path,60000)?;
            if body["clear"]==true{match std::fs::remove_file(home.join(history_file(&root,&path))){Ok(())=>{},Err(e)if e.kind()==std::io::ErrorKind::NotFound=>{},Err(e)=>return Err(e.into())};}
            return Ok(json!({"versions":versions(&home,&root,&path)?}));
        }
        let current=if create{if dir.symlink_metadata(&path).is_ok(){return Err(ApiError::new(409,"KNOWLEDGE_EXISTS","知识文档已存在"));}None}else{Some(read_bytes(&dir,&path)?)};
        if let Some(current)=current.as_ref(){let expected=if method==Method::DELETE{let h=q("expectedHash");if h.is_empty(){q("hash")}else{h}}else{text(&body,"expectedHash")?.unwrap_or("")};
            if expected.len()!=64||!expected.bytes().all(|b|b.is_ascii_hexdigit()){return Err(invalid("缺少文档版本哈希 expectedHash"));}
            if hash(current)!=expected.to_lowercase(){return Err(ApiError::new(409,"KNOWLEDGE_CONFLICT","知识文档已被其他窗口修改，请刷新后重试"));}
        }
        if method==Method::DELETE{dir.remove_file(&path)?;return Ok(json!({"deleted":true,"path":path}));}
        if route=="/api/knowledge/doc/move"{
            let destination=relative(text(&body,"newPath")?.unwrap_or(""))?;if path==destination{return Err(invalid("新路径与原路径相同"));}parent(&dir,&destination)?;
            dir.hard_link(&path,&dir,&destination).map_err(|e|if e.kind()==std::io::ErrorKind::AlreadyExists{ApiError::new(409,"KNOWLEDGE_EXISTS","知识文档已存在")}else{e.into()})?;
            if let Err(e)=dir.remove_file(&path){let _=dir.remove_file(&destination);return Err(e.into());}
            return document(&dir,&root,&destination,60000);
        }
        let content=text(&body,"content")?.ok_or_else(||invalid("缺少文档内容"))?;
        if content.len()>MAX_BYTES||content.contains('\0'){return Err(invalid("知识文档内容无效或超过 256KB"));}
        if create{parent(&dir,&path)?;let mut options=OpenOptions::new();options.write(true).create_new(true);#[cfg(unix)]{use cap_std::fs::OpenOptionsExt;options.mode(0o600);}let mut file=dir.open_with(&path,&options)?;file.write_all(content.as_bytes())?;file.sync_all()?;}
        else{
            if body["keepHistory"]==true&&current.as_deref()!=Some(content.as_bytes()){
                let current=current.unwrap();let h=hash(&current);let mut history=versions(&home,&root,&path)?;history.retain(|v|v["hash"]!=h);history.insert(0,json!({"at":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"hash":h,"markdown":String::from_utf8(current).unwrap()}));history.truncate(5);
                std::fs::create_dir_all(&home)?;let home_dir=Dir::open_ambient_dir(&home,ambient_authority())?;write_atomic(&home_dir,&history_file(&root,&path),&serde_json::to_vec(&history).map_err(|e|invalid(&e.to_string()))?)?;
            }
            write_atomic(&dir,&path,content.as_bytes())?;
        }
        document(&dir,&root,&path,60000)
    }).await?
}

const MAX_NOTES: usize = 500;
const MAX_NOTE_DEPTH: usize = 6;
const MAX_NOTE_BYTES: usize = 32 * 1024 * 1024;

fn clean_scalar(value: &str) -> String {
    let mut text = value.trim();
    if text.len() >= 2
        && ((text.starts_with('"') && text.ends_with('"'))
            || (text.starts_with('\'') && text.ends_with('\'')))
    {
        text = text[1..text.len() - 1].trim();
    }
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_frontmatter(raw: &str) -> (BTreeMap<String, Value>, String) {
    let source = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let lines: Vec<&str> = source.split('\n').collect();
    if lines.first().map(|line| line.trim()) != Some("---") {
        return (BTreeMap::new(), source);
    }
    let Some(end) = lines.iter().skip(1).position(|line| line.trim() == "---") else {
        return (BTreeMap::new(), source);
    };
    let end = end + 1;
    let mut meta: BTreeMap<String, Value> = BTreeMap::new();
    let mut list_key = String::new();
    for line in &lines[1..end] {
        if let Some(item) = line.trim().strip_prefix("- ") {
            if !list_key.is_empty() {
                let entry = meta.entry(list_key.clone()).or_insert_with(|| json!([]));
                if let Some(items) = entry.as_array_mut() {
                    items.push(json!(clean_scalar(item)));
                }
            }
            continue;
        }
        list_key.clear();
        let trimmed = line.trim();
        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        if key
            .chars()
            .any(|c| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        {
            continue;
        }
        let key = key.to_ascii_lowercase();
        let value = value.trim();
        if value.is_empty() {
            meta.insert(key.clone(), json!([]));
            list_key = key;
        } else if let Some(inner) = value
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
        {
            let items: Vec<Value> = inner
                .split(',')
                .map(clean_scalar)
                .filter(|item| !item.is_empty())
                .map(|item| json!(item))
                .collect();
            meta.insert(key, json!(items));
        } else {
            meta.insert(key, json!(clean_scalar(value)));
        }
    }
    (
        meta,
        lines[end + 1..]
            .join("\n")
            .trim_start_matches('\n')
            .to_string(),
    )
}

fn meta_text(meta: &BTreeMap<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        if let Some(text) = meta.get(*key).and_then(Value::as_str) {
            let text = clean_scalar(text);
            if !text.is_empty() {
                return text;
            }
        }
    }
    String::new()
}

fn parse_note(raw: &str, rel_path: &str) -> Option<Value> {
    if raw.contains('\0') {
        return None;
    }
    let (meta, body) = parse_frontmatter(raw);
    let lines: Vec<&str> = body.split('\n').collect();
    let mut title = meta_text(&meta, &["title"]);
    if title.is_empty()
        && let Some(line) = lines
            .iter()
            .find(|line| line.starts_with("# ") && line.len() > 2)
    {
        let heading = line
            .trim_start_matches("# ")
            .trim_end_matches('#')
            .trim_end()
            .replace(['*', '_', '`', '~'], "");
        title = clean_scalar(&heading);
    }
    if title.is_empty() {
        title = Path::new(rel_path)
            .file_stem()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| rel_path.to_string());
    }
    title = title.chars().take(200).collect();
    let mut summary = meta_text(&meta, &["summary", "description"]);
    let summary_explicit = !summary.is_empty();
    if summary.is_empty() {
        for raw_line in &lines {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let stripped = line
                .strip_prefix("- ")
                .or_else(|| line.strip_prefix("* "))
                .or_else(|| line.strip_prefix("+ "))
                .unwrap_or(line);
            let text = clean_scalar(stripped);
            if !text.is_empty() {
                summary = text;
                break;
            }
        }
    }
    summary = summary.chars().take(260).collect();
    let mut tags: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for key in ["tags", "keywords"] {
        match meta.get(key) {
            Some(Value::Array(items)) => {
                for item in items {
                    push_tag(item.as_str().unwrap_or(""), &mut tags, &mut seen);
                }
            }
            Some(Value::String(text)) => {
                for item in text.split(',').flat_map(|item| item.split('\n')) {
                    push_tag(item, &mut tags, &mut seen);
                }
            }
            _ => {}
        }
        if tags.len() >= 20 {
            break;
        }
    }
    Some(json!({
        "path": rel_path,
        "title": title,
        "tags": tags,
        "summary": summary,
        "summaryExplicit": summary_explicit,
        "content": body.trim_end(),
    }))
}

fn push_tag(raw: &str, tags: &mut Vec<Value>, seen: &mut std::collections::HashSet<String>) {
    if tags.len() >= 20 {
        return;
    }
    let tag: String = clean_scalar(raw)
        .trim_start_matches('#')
        .chars()
        .take(80)
        .collect();
    let key = tag.to_lowercase();
    if !tag.is_empty() && seen.insert(key) {
        tags.push(json!(tag));
    }
}

pub(crate) fn learning_folder(project: &str) -> String {
    let resolved = std::fs::canonicalize(project)
        .map(|path| display_path(&path))
        .unwrap_or_else(|_| project.to_string());
    let mut key = resolved.trim_end_matches(['/', '\\']).to_string();
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    let digest = format!("{:x}", Sha256::digest(key.as_bytes()));
    format!("learned/{}", &digest[..16])
}

pub(crate) fn relevant_learning_path(rel_path: &str, folders: &[String]) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("learned/") else {
        return true;
    };
    let Some((hash, _)) = rest.split_once('/') else {
        return true;
    };
    if hash.len() != 16 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return true;
    }
    folders.iter().any(|folder| {
        rel_path
            .to_ascii_lowercase()
            .starts_with(&format!("{folder}/"))
    })
}

fn collect_notes(
    root: &Path,
    dir: &Path,
    depth: usize,
    folders: &[String],
    total_bytes: &mut usize,
    files: &mut Vec<(PathBuf, String)>,
) {
    if depth > MAX_NOTE_DEPTH || files.len() >= MAX_NOTES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        if files.len() >= MAX_NOTES {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_symlink() {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if kind.is_dir() {
            if name == "node_modules" || !relevant_learning_path(&format!("{rel}/"), folders) {
                continue;
            }
            collect_notes(root, &path, depth + 1, folders, total_bytes, files);
            continue;
        }
        if !kind.is_file() {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if !(lower.ends_with(".md") || lower.ends_with(".markdown")) {
            continue;
        }
        let Ok(info) = entry.metadata() else {
            continue;
        };
        let size = info.len() as usize;
        if size > MAX_BYTES || *total_bytes + size > MAX_NOTE_BYTES {
            continue;
        }
        *total_bytes += size;
        files.push((path, rel));
    }
}

/// Load a bounded knowledge corpus for one dispatch batch.
pub(crate) fn dispatch_notes(home: &Path, projects: &[String]) -> Vec<Value> {
    let root = std::env::var("AGENTSPLIT_KNOWLEDGE_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("knowledge"));
    let folders: Vec<String> = projects.iter().map(|path| learning_folder(path)).collect();
    let mut files = Vec::new();
    let mut total = 0;
    collect_notes(&root, &root, 0, &folders, &mut total, &mut files);
    files
        .into_iter()
        .filter_map(|(path, rel)| {
            let raw = std::fs::read_to_string(&path).ok()?;
            parse_note(&raw, &rel)
        })
        .collect()
}
