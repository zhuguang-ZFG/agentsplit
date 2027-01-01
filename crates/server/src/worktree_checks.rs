//! Native worktree overlap risk and merge preflight checks (ported from JS).
use crate::{ApiError, ApiResult, AppState, process, routes::Query};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

const MAX_WORKTREES: usize = 12;
const MAX_FILES: usize = 400;
const DIFF_OPTIONS: &[&str] = &[
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
];
const OID_RE: fn(&str) -> bool = is_oid;
const DISPLAY_LIMIT: usize = 200;

fn git_program() -> String {
    std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into())
}

fn is_oid(value: &str) -> bool {
    let len = value.len();
    (len == 40 || len == 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_zero_oid(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b == b'0')
}

fn command_failure(stderr: &str, stdout: &str) -> String {
    let detail = format!(
        "{}{}",
        stderr.trim(),
        if !stderr.trim().is_empty() && !stdout.trim().is_empty() {
            "\n"
        } else {
            ""
        }
    );
    let detail = format!("{detail}{}", stdout.trim());
    let text = detail.trim();
    if text.is_empty() {
        "command failed".to_string()
    } else {
        text.chars().take(1000).collect()
    }
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap_or(&path.to_string_lossy())
        .to_string()
}

fn normalize_for_compare(path: &Path) -> String {
    let raw = path_string(path);
    #[cfg(windows)]
    {
        raw.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw
    }
}

fn inside(parent: &Path, child: &Path) -> bool {
    // Compare normalized absolute-ish paths; mirror JS path.relative semantics.
    let p = normalize_for_compare(parent);
    let c = normalize_for_compare(child);
    if c == p {
        return true;
    }
    let sep = if cfg!(windows) { "\\" } else { "/" };
    let prefix = if p.ends_with(sep) {
        p.clone()
    } else {
        format!("{p}{sep}")
    };
    c.starts_with(&prefix)
}

#[derive(Clone, Debug)]
struct Worktree {
    path: PathBuf,
    head: String,
    branch: String,
    exists: bool,
    bare: bool,
    prunable: bool,
}

fn parse_worktrees_porcelain(stdout: &str) -> Vec<Worktree> {
    let mut out = Vec::new();
    let mut cur: Option<Worktree> = None;
    let mut saw = false;
    let flush = |out: &mut Vec<Worktree>, cur: &mut Option<Worktree>| {
        if let Some(item) = cur.take() {
            out.push(item);
        }
    };
    for raw in stdout.split('\0') {
        if raw.is_empty() {
            continue;
        }
        if let Some(value) = raw.strip_prefix("worktree ") {
            saw = true;
            flush(&mut out, &mut cur);
            let path = PathBuf::from(value);
            cur = Some(Worktree {
                exists: path.exists(),
                path,
                head: String::new(),
                branch: String::new(),
                bare: false,
                prunable: false,
            });
            continue;
        }
        let Some(w) = cur.as_mut() else { continue };
        if let Some(head) = raw.strip_prefix("HEAD ") {
            w.head = head.trim().to_string();
        } else if let Some(branch) = raw.strip_prefix("branch ") {
            let b = branch.trim();
            w.branch = b.strip_prefix("refs/heads/").unwrap_or(b).to_string();
        } else if raw == "detached" {
            w.branch.clear();
        } else if raw == "bare" {
            w.bare = true;
        } else if raw == "prunable" || raw.starts_with("prunable ") {
            w.prunable = true;
        }
    }
    if saw {
        flush(&mut out, &mut cur);
    }
    out
}

async fn git_capture(
    cwd: &Path,
    args: &[String],
    timeout_seconds: u64,
) -> ApiResult<process::Captured> {
    process::capture_in(&git_program(), args, cwd, None, timeout_seconds, Some(&[])).await
}

async fn git_stdout(cwd: &Path, args: &[String], timeout_seconds: u64) -> Result<String, String> {
    let result = git_capture(cwd, args, timeout_seconds)
        .await
        .map_err(|e| e.body.error)?;
    if result.code != 0 {
        return Err(command_failure(&result.stderr, &result.stdout));
    }
    Ok(result.stdout)
}

#[derive(Debug)]
struct WorktreeListing {
    is_git: bool,
    git_root: Option<String>,
    worktrees: Vec<Worktree>,
}

async fn list_worktrees(target: &Path) -> ApiResult<WorktreeListing> {
    let root_args = vec![
        "-c".into(),
        "core.quotePath=false".into(),
        "rev-parse".into(),
        "--show-toplevel".into(),
    ];
    let root = match git_capture(target, &root_args, 15).await {
        Ok(result) if result.code == 0 => {
            let text = result.stdout.trim();
            if text.is_empty() {
                return Ok(WorktreeListing {
                    is_git: false,
                    git_root: None,
                    worktrees: vec![],
                });
            }
            PathBuf::from(text)
        }
        Ok(_) => {
            return Ok(WorktreeListing {
                is_git: false,
                git_root: None,
                worktrees: vec![],
            });
        }
        Err(_) => {
            return Ok(WorktreeListing {
                is_git: false,
                git_root: None,
                worktrees: vec![],
            });
        }
    };
    let list_args = vec![
        "-c".into(),
        "core.quotePath=false".into(),
        "worktree".into(),
        "list".into(),
        "--porcelain".into(),
        "-z".into(),
    ];
    let listed = match git_capture(&root, &list_args, 15).await {
        Ok(result) if result.code == 0 => parse_worktrees_porcelain(&result.stdout),
        _ => vec![],
    };
    Ok(WorktreeListing {
        is_git: true,
        git_root: Some(path_string(&root)),
        worktrees: listed,
    })
}

#[derive(Clone, Debug)]
struct DirtyFile {
    path: String,
    status: String,
}

#[derive(Clone, Debug)]
struct RiskWorktree {
    path: String,
    head: String,
    branch: String,
    panes: Vec<String>,
    dirty: Vec<DirtyFile>,
    committed: BTreeMap<String, String>, // path -> status
}

#[derive(Clone, Debug)]
struct Range {
    start: f64,
    end: f64,
}

fn short_head(head: &str) -> String {
    head.chars().take(8).collect()
}

fn parse_dirty_status(porcelain_z: &str) -> Vec<DirtyFile> {
    porcelain_z
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let status = s.chars().take(2).collect::<String>().trim().to_string();
            let path = if s.len() >= 3 {
                s[3..].to_string()
            } else {
                String::new()
            };
            DirtyFile { path, status }
        })
        .filter(|f| !f.path.is_empty())
        .collect()
}

fn parse_name_status_z(
    text: &str,
    max_files: usize,
    warnings: &mut Vec<String>,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let fields: Vec<&str> = text.split('\0').collect();
    let mut i = 0usize;
    while i + 1 < fields.len() {
        let status = fields[i];
        let name = fields[i + 1];
        i += 2;
        if status.is_empty() || name.is_empty() {
            continue;
        }
        if out.len() >= max_files {
            push_warn(warnings, "分支变更过多，结果不完整".to_string());
            break;
        }
        out.insert(name.to_string(), status.to_string());
    }
    out
}

fn ranges_by_file(diff: &str) -> BTreeMap<String, Vec<Range>> {
    let mut ranges: BTreeMap<String, Vec<Range>> = BTreeMap::new();
    let mut file = String::new();
    let mut in_header = false;
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            file.clear();
            in_header = true;
            continue;
        }
        if in_header && line.starts_with("--- a/") {
            file = line[6..].trim_end_matches('\t').to_string();
            continue;
        }
        if line.starts_with("@@ ") {
            in_header = false;
            if file.is_empty() {
                continue;
            }
            // @@ -(\d+)(?:,(\d+))? +\d+(?:,\d+)? @@
            let Some(rest) = line.strip_prefix("@@ -") else {
                continue;
            };
            let Some((old_part, _)) = rest.split_once(" +") else {
                continue;
            };
            let (start_s, count_s) = if let Some((s, c)) = old_part.split_once(',') {
                (s, c)
            } else {
                (old_part, "1")
            };
            let Ok(start) = start_s.parse::<f64>() else {
                continue;
            };
            let Ok(count) = count_s.parse::<f64>() else {
                continue;
            };
            let (rs, re) = if count != 0.0 {
                (start, start + count - 1.0)
            } else {
                (start + 0.5, start + 0.5)
            };
            ranges
                .entry(file.clone())
                .or_default()
                .push(Range { start: rs, end: re });
        }
    }
    ranges
}

#[derive(Clone, Debug)]
struct OverlapRange {
    start: i64,
    end: i64,
    insertion: bool,
}

fn intersections(a: &[Range], b: &[Range]) -> Vec<OverlapRange> {
    let mut result = Vec::new();
    let mut i = 0usize;
    let mut j = 0usize;
    while i < a.len() && j < b.len() && result.len() < 20 {
        let start = a[i].start.max(b[j].start);
        let end = a[i].end.min(b[j].end);
        if start <= end {
            let insertion = start.fract() != 0.0;
            result.push(OverlapRange {
                start: start.floor() as i64,
                end: end.floor() as i64,
                insertion,
            });
        }
        if a[i].end <= b[j].end {
            i += 1;
        } else {
            j += 1;
        }
    }
    result
}

fn push_warn(warnings: &mut Vec<String>, message: String) {
    if !warnings.iter().any(|w| w == &message) {
        warnings.push(message);
    }
}
async fn git_in_tree(tree: &Path, args: &[String], timeout_seconds: u64) -> Result<String, String> {
    let mut full = vec!["-c".to_string(), "core.quotePath=false".to_string()];
    full.extend(args.iter().cloned());
    git_stdout(tree, &full, timeout_seconds).await
}

fn make_risk_worktree(
    path: String,
    head: String,
    branch: String,
    panes: Vec<String>,
    dirty: Vec<DirtyFile>,
) -> RiskWorktree {
    RiskWorktree {
        path,
        head,
        branch,
        panes,
        dirty,
        committed: BTreeMap::new(),
    }
}

fn dirty_to_json(dirty: &[DirtyFile]) -> Vec<Value> {
    dirty
        .iter()
        .map(|f| json!({"path": f.path, "status": f.status}))
        .collect()
}

fn committed_to_json(committed: &BTreeMap<String, String>) -> Vec<Value> {
    committed
        .iter()
        .map(|(path, status)| json!({"path": path, "status": status}))
        .collect()
}

fn pane_active_from_meta(meta: &Value) -> Option<(String, String, bool, bool)> {
    // returns (id, cwd, running, remote)
    let id = meta.get("id").and_then(Value::as_str)?.to_string();
    let cwd = meta
        .get("cwd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if cwd.is_empty() {
        return None;
    }
    let running = meta
        .get("running")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let remote = !meta.get("remote").unwrap_or(&Value::Null).is_null();
    let agent = !meta.get("agent").unwrap_or(&Value::Null).is_null();
    if !running || !agent || remote {
        return None;
    }
    Some((id, cwd, running, remote))
}

pub(crate) async fn risks(state: &AppState, query: &Query) -> ApiResult<Value> {
    let active = query.get("active").map(|s| s.as_str()) == Some("1");
    let pane_metas = state.panes.list();
    let mut panes: Vec<(String, PathBuf)> = Vec::new();
    for meta in &pane_metas {
        if let Some((id, cwd, _, _)) = pane_active_from_meta(meta) {
            panes.push((id, PathBuf::from(cwd)));
        }
    }

    let mut result = json!({
        "root": Value::Null,
        "risks": [],
        "worktrees": [],
        "checked": false,
        "warnings": [],
        "activeAgents": 0,
    });
    if active && panes.len() < 2 {
        return Ok(result);
    }

    let target = crate::git::project_directory(
        query.get("path").map(String::as_str).unwrap_or_default(),
        &state.config.cwd,
        "目录不存在",
    )
    .await?;
    let listing = list_worktrees(&target).await?;
    if !listing.is_git {
        return Ok(result);
    }
    result["root"] = listing
        .git_root
        .clone()
        .map(Value::String)
        .unwrap_or(Value::Null);

    let mut warnings: Vec<String> = Vec::new();
    let mut owners: BTreeMap<usize, Vec<String>> = BTreeMap::new(); // index into candidates
    let candidates: Vec<Worktree> = listing
        .worktrees
        .iter()
        .filter(|t| !t.bare && t.exists)
        .cloned()
        .collect();

    let mut active_agents = 0usize;
    for (pane_id, pane_cwd) in &panes {
        // find deepest matching candidate
        let mut best: Option<(usize, usize)> = None; // (idx, path_len)
        for (idx, tree) in candidates.iter().enumerate() {
            if inside(&tree.path, pane_cwd) {
                let len = path_string(&tree.path).len();
                if best.map(|(_, l)| len > l).unwrap_or(true) {
                    best = Some((idx, len));
                }
            }
        }
        if let Some((idx, _)) = best {
            owners.entry(idx).or_default().push(pane_id.clone());
            active_agents += 1;
        }
    }
    result["activeAgents"] = Value::from(active_agents as u64);

    if active && owners.len() < 2 {
        result["warnings"] = json!(warnings);
        return Ok(result);
    }

    let mut selected_indices: Vec<usize> = if active {
        owners.keys().copied().collect()
    } else {
        (0..candidates.len()).collect()
    };
    selected_indices.sort();
    if selected_indices.len() > MAX_WORKTREES {
        push_warn(&mut warnings, format!("仅检查前 {MAX_WORKTREES} 个工作区"));
        selected_indices.truncate(MAX_WORKTREES);
    }

    // build worktree records
    let mut worktrees: Vec<RiskWorktree> = Vec::new();
    let mut index_map: BTreeMap<usize, usize> = BTreeMap::new(); // candidate idx -> worktrees idx
    for idx in &selected_indices {
        let tree = &candidates[*idx];
        let args = vec![
            "status".to_string(),
            "--porcelain=v1".to_string(),
            "--no-renames".to_string(),
            "-z".to_string(),
            "-uall".to_string(),
        ];
        match git_in_tree(&tree.path, &args, 7).await {
            Ok(status) => {
                let mut dirty = parse_dirty_status(&status);
                if dirty.len() > MAX_FILES {
                    push_warn(
                        &mut warnings,
                        format!("每个工作区最多检查 {MAX_FILES} 个本地变更"),
                    );
                    dirty.truncate(MAX_FILES);
                }
                let branch = if !tree.branch.is_empty() {
                    tree.branch.clone()
                } else {
                    short_head(&tree.head)
                };
                let branch = if branch.is_empty() {
                    "未提交".to_string()
                } else {
                    branch
                };
                index_map.insert(*idx, worktrees.len());
                worktrees.push(make_risk_worktree(
                    path_string(&tree.path),
                    tree.head.clone(),
                    branch,
                    owners.get(idx).cloned().unwrap_or_default(),
                    dirty,
                ));
            }
            Err(_) => {
                push_warn(
                    &mut warnings,
                    format!("无法读取工作区：{}", path_string(&tree.path)),
                );
            }
        }
    }

    // caches
    let mut file_cache: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut range_cache: BTreeMap<String, BTreeMap<String, Vec<Range>>> = BTreeMap::new();
    let mut base_cache: BTreeMap<String, Result<String, String>> = BTreeMap::new();

    async fn cached_files(
        cache: &mut BTreeMap<String, BTreeMap<String, String>>,
        key: String,
        tree: &RiskWorktree,
        base: &str,
        warnings: &mut Vec<String>,
    ) -> BTreeMap<String, String> {
        if let Some(v) = cache.get(&key) {
            return v.clone();
        }
        let mut args: Vec<String> = DIFF_OPTIONS.iter().map(|s| s.to_string()).collect();
        args.extend([
            "--name-status".to_string(),
            "-z".to_string(),
            base.to_string(),
            tree.head.clone(),
            "--".to_string(),
        ]);
        let value = match git_in_tree(Path::new(&tree.path), &args, 7).await {
            Ok(out) => parse_name_status_z(&out, MAX_FILES, warnings),
            Err(_) => BTreeMap::new(),
        };
        cache.insert(key, value.clone());
        value
    }

    async fn cached_ranges(
        cache: &mut BTreeMap<String, BTreeMap<String, Vec<Range>>>,
        key: String,
        tree_path: &str,
        base: &str,
        warnings: &mut Vec<String>,
    ) -> BTreeMap<String, Vec<Range>> {
        if let Some(v) = cache.get(&key) {
            return v.clone();
        }
        let mut args: Vec<String> = DIFF_OPTIONS.iter().map(|s| s.to_string()).collect();
        args.extend([
            "--src-prefix=a/".to_string(),
            "--dst-prefix=b/".to_string(),
            "--unified=0".to_string(),
            base.to_string(),
            "--".to_string(),
        ]);
        let value = match git_in_tree(Path::new(tree_path), &args, 7).await {
            Ok(out) => ranges_by_file(&out),
            Err(_) => {
                push_warn(
                    warnings,
                    "部分差异过大或不可读取，已退回文件级对比".to_string(),
                );
                BTreeMap::new()
            }
        };
        cache.insert(key, value.clone());
        value
    }

    async fn cached_base(
        cache: &mut BTreeMap<String, Result<String, String>>,
        key: String,
        left_path: &str,
        left_head: &str,
        right_head: &str,
    ) -> Result<String, String> {
        if let Some(v) = cache.get(&key) {
            return v.clone();
        }
        let args = vec![
            "merge-base".to_string(),
            left_head.to_string(),
            right_head.to_string(),
        ];
        let v = match git_in_tree(Path::new(left_path), &args, 7).await {
            Ok(out) => Ok(out.trim().to_string()),
            Err(e) => Err(e),
        };
        cache.insert(key, v.clone());
        v
    }

    let mut risks: Vec<Value> = Vec::new();
    'outer: for i in 0..worktrees.len() {
        for j in (i + 1)..worktrees.len() {
            let (left_head, right_head, left_path, left_branch, right_branch) = {
                let l = &worktrees[i];
                let r = &worktrees[j];
                (
                    l.head.clone(),
                    r.head.clone(),
                    l.path.clone(),
                    l.branch.clone(),
                    r.branch.clone(),
                )
            };
            let base = if left_head == right_head {
                Ok(left_head.clone())
            } else {
                let mut pair = [left_head.clone(), right_head.clone()];
                pair.sort();
                let key = format!("{} {}", pair[0], pair[1]);
                cached_base(&mut base_cache, key, &left_path, &left_head, &right_head).await
            };
            let base = match base {
                Ok(b) if !b.is_empty() => b,
                _ => {
                    push_warn(
                        &mut warnings,
                        format!(
                            "无法对比 {left_branch} 与 {right_branch}，请检查共同基线与分支状态"
                        ),
                    );
                    continue;
                }
            };

            let (left_dirty, right_dirty) = {
                let l = &worktrees[i];
                let r = &worktrees[j];
                (l.dirty.clone(), r.dirty.clone())
            };
            let left_files = if worktrees[i].head == base {
                left_dirty
                    .iter()
                    .map(|f| (f.path.clone(), f.status.clone()))
                    .collect::<BTreeMap<_, _>>()
            } else {
                let committed = cached_files(
                    &mut file_cache,
                    format!("{base}:{}", worktrees[i].head),
                    &worktrees[i].clone(),
                    &base,
                    &mut warnings,
                )
                .await;
                // record committed on tree
                for (p, s) in &committed {
                    worktrees[i].committed.insert(p.clone(), s.clone());
                }
                let mut combined = committed;
                for f in &left_dirty {
                    combined.insert(f.path.clone(), f.status.clone());
                }
                combined
            };
            let right_files = if worktrees[j].head == base {
                right_dirty
                    .iter()
                    .map(|f| (f.path.clone(), f.status.clone()))
                    .collect::<BTreeMap<_, _>>()
            } else {
                let committed = cached_files(
                    &mut file_cache,
                    format!("{base}:{}", worktrees[j].head),
                    &worktrees[j].clone(),
                    &base,
                    &mut warnings,
                )
                .await;
                for (p, s) in &committed {
                    worktrees[j].committed.insert(p.clone(), s.clone());
                }
                let mut combined = committed;
                for f in &right_dirty {
                    combined.insert(f.path.clone(), f.status.clone());
                }
                combined
            };

            let common: Vec<String> = left_files
                .keys()
                .filter(|k| right_files.contains_key(*k))
                .cloned()
                .collect();
            if common.is_empty() {
                continue;
            }
            let left_ranges = cached_ranges(
                &mut range_cache,
                format!("{}\0{}", worktrees[i].path, base),
                &worktrees[i].path,
                &base,
                &mut warnings,
            )
            .await;
            let right_ranges = cached_ranges(
                &mut range_cache,
                format!("{}\0{}", worktrees[j].path, base),
                &worktrees[j].path,
                &base,
                &mut warnings,
            )
            .await;
            for file in common {
                let overlap = intersections(
                    left_ranges.get(&file).map(|v| v.as_slice()).unwrap_or(&[]),
                    right_ranges.get(&file).map(|v| v.as_slice()).unwrap_or(&[]),
                );
                let ranges_json: Vec<Value> = overlap
                    .iter()
                    .map(|r| json!({"start": r.start, "end": r.end, "insertion": r.insertion}))
                    .collect();
                risks.push(json!({
                    "path": file,
                    "kind": if overlap.is_empty() { "same-file" } else { "line-overlap" },
                    "ranges": ranges_json,
                    "worktrees": [worktrees[i].path.clone(), worktrees[j].path.clone()],
                    "branches": [worktrees[i].branch.clone(), worktrees[j].branch.clone()],
                    "statuses": [left_files.get(&file).cloned().unwrap_or_default(), right_files.get(&file).cloned().unwrap_or_default()],
                }));
                if risks.len() >= MAX_FILES {
                    push_warn(&mut warnings, format!("仅列出前 {MAX_FILES} 项重叠"));
                    break 'outer;
                }
            }
        }
    }

    // finalize worktrees json
    let worktrees_json: Vec<Value> = worktrees
        .iter()
        .map(|t| {
            json!({
                "path": t.path,
                "head": t.head,
                "branch": t.branch,
                "panes": t.panes,
                "dirty": dirty_to_json(&t.dirty),
                "committed": committed_to_json(&t.committed),
            })
        })
        .collect();

    result["worktrees"] = Value::Array(worktrees_json);
    result["risks"] = Value::Array(risks);
    result["warnings"] = Value::Array(warnings.into_iter().map(Value::String).collect());
    result["checked"] = Value::Bool(true);
    Ok(result)
}

fn preflight_failure(message: impl Into<String>, status: u16) -> ApiError {
    ApiError::new(status, "PREFLIGHT_FAILED", message.into())
}

fn select_tree_for_preflight(
    listing: &WorktreeListing,
    directory: &Path,
) -> Result<Worktree, ApiError> {
    let dir_norm = normalize_for_compare(
        &directory
            .canonicalize()
            .unwrap_or_else(|_| directory.to_path_buf()),
    );
    let tree = listing.worktrees.iter().find(|entry| {
        let entry_norm = normalize_for_compare(
            &entry
                .path
                .canonicalize()
                .unwrap_or_else(|_| entry.path.clone()),
        );
        entry_norm == dir_norm
    });
    let Some(tree) = tree else {
        return Err(ApiError::new(
            409,
            "WORKTREE_NOT_FOUND",
            "请选择同一仓库中已有提交、已检出分支的两个工作区。请刷新工作区列表。",
        ));
    };
    if !tree.exists
        || tree.bare
        || tree.prunable
        || tree.branch.is_empty()
        || !OID_RE(&tree.head)
        || is_zero_oid(&tree.head)
    {
        return Err(ApiError::new(
            409,
            "WORKTREE_NOT_READY",
            "请选择同一仓库中已有提交、已检出分支的两个工作区。请刷新工作区列表。",
        ));
    }
    Ok(tree.clone())
}

fn files_from_status(text: &str) -> Value {
    let files: Vec<&str> = text.split('\0').filter(|s| !s.is_empty()).collect();
    let count = files.len();
    let listed: Vec<Value> = files
        .iter()
        .take(DISPLAY_LIMIT)
        .map(|row| {
            let status = row.chars().take(2).collect::<String>().trim().to_string();
            let path = if row.len() >= 3 {
                row[3..].to_string()
            } else {
                String::new()
            };
            json!({"status": status, "path": path})
        })
        .collect();
    json!({"count": count, "files": listed})
}

async fn capture_with_env(
    program: &str,
    args: &[String],
    cwd: &Path,
    env_overrides: &[(String, String)],
    seconds: u64,
) -> ApiResult<process::Captured> {
    process::capture_in(program, args, cwd, None, seconds, Some(env_overrides)).await
}

async fn simulate_merge(destination: &Worktree, source: &Worktree) -> Result<Value, ApiError> {
    // Locate objects dir of destination
    let objects_args = vec![
        "-c".into(),
        "core.quotePath=false".into(),
        "rev-parse".into(),
        "--path-format=absolute".into(),
        "--git-path".into(),
        "objects".into(),
    ];
    let objects_out = git_stdout(&destination.path, &objects_args, 12)
        .await
        .map_err(|e| ApiError::new(502, "GIT_FAILED", format!("无法定位 Git 对象目录：{e}")))?;
    let objects = objects_out.trim_end_matches(['\r', '\n']).to_string();
    let objects_path = PathBuf::from(&objects);
    if !objects_path.is_absolute() {
        return Err(ApiError::new(
            400,
            "PREFLIGHT_FAILED",
            "无法定位 Git 对象目录，预检已停止。",
        ));
    }

    let scratch = tempfile::Builder::new()
        .prefix("agentsplit-merge-")
        .tempdir()?;
    let dir = scratch.path();

    let result: Result<Value, ApiError> = async {
        let no_global = dir.join("no-global-config");
        std::fs::write(&no_global, "")?;

        let format = if source.head.len() == 64 {
            "sha256"
        } else {
            "sha1"
        };
        let init_args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            "init".into(),
            "--quiet".into(),
            "--bare".into(),
            "--template=".into(),
            format!("--object-format={format}"),
        ];
        let init_env: Vec<(String, String)> = vec![
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_GLOBAL".into(), path_string(&no_global)),
            ("GIT_ATTR_NOSYSTEM".into(), "1".into()),
            ("GIT_CONFIG_COUNT".into(), "0".into()),
        ];
        let init_res = capture_with_env(&git_program(), &init_args, dir, &init_env, 12).await?;
        if init_res.code != 0 {
            return Err(ApiError::new(
                502,
                "GIT_FAILED",
                format!(
                    "无法初始化预检仓库：{}",
                    command_failure(&init_res.stderr, &init_res.stdout)
                ),
            ));
        }

        let mut merge_env = init_env.clone();
        merge_env.push(("GIT_ALTERNATE_OBJECT_DIRECTORIES".into(), objects.clone()));

        let merge_args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            "merge-tree".into(),
            "--write-tree".into(),
            "--name-only".into(),
            "--no-messages".into(),
            "-z".into(),
            destination.head.clone(),
            source.head.clone(),
        ];
        let merge_res = capture_with_env(&git_program(), &merge_args, dir, &merge_env, 30).await?;
        let (conflict, output) = if merge_res.code == 0 {
            (false, merge_res.stdout.clone())
        } else if merge_res.code == 1 {
            (true, merge_res.stdout.clone())
        } else {
            return Err(ApiError::new(
                502,
                "GIT_FAILED",
                format!(
                    "Git 无法预演合并，请检查 merge-tree --write-tree 支持和仓库完整性：{}",
                    command_failure(&merge_res.stderr, &merge_res.stdout)
                ),
            ));
        };

        let mut parts = output.split('\0');
        let tree_oid = parts.next().unwrap_or("");
        if !OID_RE(tree_oid) {
            return Err(ApiError::new(
                502,
                "GIT_FAILED",
                "Git 未返回有效合并结果，无法判断冲突。",
            ));
        }
        let paths: Vec<String> = parts
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
        let conflict_count = paths.len();
        let conflicts: Vec<Value> = paths
            .into_iter()
            .take(DISPLAY_LIMIT)
            .map(Value::String)
            .collect();
        Ok(json!({
            "kind": if conflict { "conflict" } else { "clean" },
            "conflicts": conflicts,
            "conflictCount": conflict_count,
        }))
    }
    .await;

    result
}

fn validate_absolute_path(name: &str, value: &str) -> Result<PathBuf, ApiError> {
    if value.is_empty() || value.contains('\0') {
        return Err(preflight_failure(format!("{name} 需要绝对路径。"), 400));
    }
    let p = PathBuf::from(value);
    if !p.is_absolute() {
        return Err(preflight_failure(format!("{name} 需要绝对路径。"), 400));
    }
    // JS parity: absolute + no NUL only.
    Ok(p)
}

pub(crate) async fn preflight(state: &AppState, body: &Value) -> ApiResult<Value> {
    let target = match body["path"].as_str().filter(|s| !s.is_empty()) {
        Some(path) => validate_absolute_path("工程", path)?,
        None => state.config.cwd.clone(),
    };
    let source_raw = body["source"].as_str().unwrap_or_default();
    let destination_raw = body["destination"].as_str().unwrap_or_default();
    let source_path = validate_absolute_path("来源", source_raw)?;
    let destination_path = validate_absolute_path("目标", destination_raw)?;

    let listing = list_worktrees(&target).await?;
    if !listing.is_git {
        return Err(ApiError::new(400, "NOT_GIT", "当前工程不是 Git 仓库"));
    }
    let source = select_tree_for_preflight(&listing, &source_path)?;
    let destination = select_tree_for_preflight(&listing, &destination_path)?;
    if normalize_for_compare(&source.path) == normalize_for_compare(&destination.path) {
        return Err(preflight_failure("来源与目标不能是同一个工作区。", 400));
    }

    let cwd = &destination.path;
    let range = format!("{}...{}", destination.head, source.head);

    // merge-base --all
    let bases_args = vec![
        "-c".into(),
        "core.quotePath=false".into(),
        "merge-base".into(),
        "--all".into(),
        destination.head.clone(),
        source.head.clone(),
    ];
    let bases_res = capture_with_env(&git_program(), &bases_args, cwd, &[], 12).await?;
    if bases_res.code != 0 {
        // JS: code==1 means no common ancestor
        if bases_res.code == 1 {
            return Err(ApiError::new(
                409,
                "NO_MERGE_BASE",
                "两个分支没有可见的共同祖先，请检查分支来源或浅克隆历史。",
            ));
        }
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!(
                "无法确定共同祖先：{}",
                command_failure(&bases_res.stderr, &bases_res.stdout)
            ),
        ));
    }
    let bases: Vec<String> = bases_res
        .stdout
        .trim()
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if bases.is_empty() || !bases.iter().all(|b| OID_RE(b)) {
        return Err(preflight_failure("无法确定共同祖先。", 400));
    }
    let base0 = bases[0].clone();

    // dirty status for source/destination
    let status_args = |p: &Path| {
        (
            p.to_path_buf(),
            vec![
                "-c".to_string(),
                "core.quotePath=false".to_string(),
                "-c".to_string(),
                "core.fsmonitor=false".to_string(),
                "status".to_string(),
                "--porcelain=v1".to_string(),
                "--no-renames".to_string(),
                "-z".to_string(),
                "-uall".to_string(),
            ],
        )
    };
    let (src_path_s, src_status_args) = status_args(&source.path);
    let (dst_path_s, dst_status_args) = status_args(&destination.path);
    let git = git_program();
    let counts_args = [
        "-c".into(),
        "core.quotePath=false".into(),
        "rev-list".into(),
        "--left-right".into(),
        "--count".into(),
        range,
    ];
    let changes_args = [
        "-c".into(),
        "core.quotePath=false".into(),
        "diff".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        "--no-renames".into(),
        "--name-status".into(),
        "-z".into(),
        base0,
        source.head.clone(),
        "--".into(),
    ];
    let (counts_res, changes_res, src_status_res, dst_status_res) = tokio::join!(
        capture_with_env(&git, &counts_args, cwd, &[], 12),
        capture_with_env(&git, &changes_args, cwd, &[], 12),
        capture_with_env(&git, &src_status_args, &src_path_s, &[], 12),
        capture_with_env(&git, &dst_status_args, &dst_path_s, &[], 12),
    );
    let counts = counts_res?;
    if counts.code != 0 {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!(
                "无法确定分支提交差异：{}",
                command_failure(&counts.stderr, &counts.stdout)
            ),
        ));
    }
    let changes = changes_res?;
    if changes.code != 0 {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!(
                "无法读取分支变更：{}",
                command_failure(&changes.stderr, &changes.stdout)
            ),
        ));
    }
    let src_status = src_status_res?;
    if src_status.code != 0 {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!(
                "无法读取来源工作区状态：{}",
                command_failure(&src_status.stderr, &src_status.stdout)
            ),
        ));
    }
    let dst_status = dst_status_res?;
    if dst_status.code != 0 {
        return Err(ApiError::new(
            502,
            "GIT_FAILED",
            format!(
                "无法读取目标工作区状态：{}",
                command_failure(&dst_status.stderr, &dst_status.stdout)
            ),
        ));
    }

    let mut count_parts = counts.stdout.split_whitespace();
    let behind: i64 = count_parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| preflight_failure("无法确定分支提交差异。", 400))?;
    let ahead: i64 = count_parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| preflight_failure("无法确定分支提交差异。", 400))?;

    let fields: Vec<&str> = changes.stdout.split('\0').collect();
    let mut files: Vec<Value> = Vec::new();
    let mut i = 0usize;
    while i + 1 < fields.len() && files.len() < DISPLAY_LIMIT {
        let status = fields[i];
        let path = fields[i + 1];
        i += 2;
        if status.is_empty() || path.is_empty() {
            continue;
        }
        files.push(json!({"status": status, "path": path}));
    }
    let changes_count = (fields.iter().filter(|s| !s.is_empty()).count()) / 2;

    let mut result = if ahead > 0 && behind > 0 {
        simulate_merge(&destination, &source).await?
    } else {
        json!({
            "kind": if ahead > 0 { "fast-forward" } else { "up-to-date" },
            "conflicts": [],
            "conflictCount": 0,
        })
    };

    // freshness check
    let latest = list_worktrees(&target).await?;
    if !latest.is_git {
        return Err(ApiError::new(
            409,
            "WORKTREE_CHANGED",
            "预检时分支发生变化，请刷新后重试。",
        ));
    }
    for tree in [&source, &destination] {
        let current = select_tree_for_preflight(&latest, &tree.path)?;
        if current.head != tree.head || current.branch != tree.branch {
            return Err(ApiError::new(
                409,
                "WORKTREE_CHANGED",
                "预检时分支发生变化，请刷新后重试。",
            ));
        }
    }

    let source_dirty = files_from_status(&src_status.stdout);
    let destination_dirty = files_from_status(&dst_status.stdout);

    let obj = result
        .as_object_mut()
        .ok_or_else(|| preflight_failure("内部错误", 500))?;
    obj.insert("ahead".into(), json!(ahead));
    obj.insert("behind".into(), json!(behind));
    obj.insert("bases".into(), json!(bases));
    obj.insert(
        "changes".into(),
        json!({"files": files, "count": changes_count}),
    );
    obj.insert(
        "source".into(),
        json!({
            "path": path_string(&source.path),
            "head": source.head,
            "branch": source.branch,
            "exists": source.exists,
            "bare": source.bare,
            "prunable": source.prunable,
            "dirty": source_dirty,
        }),
    );
    obj.insert(
        "destination".into(),
        json!({
            "path": path_string(&destination.path),
            "head": destination.head,
            "branch": destination.branch,
            "exists": destination.exists,
            "bare": destination.bare,
            "prunable": destination.prunable,
            "dirty": destination_dirty,
        }),
    );

    Ok(result)
}
