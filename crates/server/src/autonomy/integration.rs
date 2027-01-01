use crate::{ApiError, ApiResult, AppState, process, verify};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

const MAX_REVIEW_DIFF: usize = 5600;
const DEFAULT_PROTECTED: &[&str] = &["main", "master", "develop", "release"];

fn err(code: &str, status: u16, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}
fn i_err(code: &str, status: u16, message: impl Into<String>, details: Option<Value>) -> ApiError {
    let mut e = err(code, status, message);
    if let Some(d) = details {
        e.body.details = Some(d);
    }
    e
}
fn bad(message: impl Into<String>) -> ApiError {
    i_err("INVALID_ARGUMENTS", 400, message, None)
}
fn conflict(code: &str, message: impl Into<String>) -> ApiError {
    i_err(code, 409, message, None)
}
fn conflict_d(code: &str, message: impl Into<String>, details: Value) -> ApiError {
    i_err(code, 409, message, Some(details))
}

fn git_program() -> String {
    std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into())
}
fn gh_program() -> String {
    std::env::var("AGENTSPLIT_GH").unwrap_or_else(|_| "gh".into())
}

async fn run_text(program: &str, args: &[String], cwd: &Path, timeout: u64) -> ApiResult<String> {
    let out = process::capture(program, args, cwd, None, timeout).await?;
    if out.code != 0 {
        let detail = format!("{}{}", out.stderr, out.stdout);
        return Err(i_err(
            "GIT_FAILED",
            502,
            detail.chars().take(1000).collect::<String>(),
            None,
        ));
    }
    Ok(out.stdout)
}

async fn git_text(cwd: &Path, args: &[&str], timeout: u64) -> ApiResult<String> {
    let args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    run_text(&git_program(), &args, cwd, timeout).await
}
async fn git_ok(cwd: &Path, args: &[&str], timeout: u64) -> ApiResult<process::Captured> {
    let args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    process::capture(&git_program(), &args, cwd, None, timeout).await
}

fn normalize_rel(value: &str) -> String {
    let mut s = value.replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    while s.ends_with('/') {
        s.pop();
    }
    s
}
fn normalize_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(normalize_rel)
        .filter(|s| !s.is_empty() && s != ".")
        .collect()
}
fn covered_by(file: &str, roots: &[String]) -> bool {
    if roots.is_empty() {
        return true;
    }
    roots
        .iter()
        .any(|root| file == root || file.starts_with(&format!("{root}/")))
}
fn hits_forbidden(file: &str, forbidden: &[String]) -> bool {
    forbidden.iter().any(|entry| {
        entry == "."
            || file == entry
            || file.starts_with(&format!("{entry}/"))
            || entry.starts_with(&format!("{file}/"))
    })
}

#[derive(Clone, Debug)]
struct Worktree {
    path: PathBuf,
    head: String,
    branch: String,
    exists: bool,
    is_main: bool,
    bare: bool,
    prunable: bool,
}
fn parse_worktrees(stdout: &str) -> Vec<Worktree> {
    let mut out = Vec::new();
    let mut cur: Option<Worktree> = None;
    let flush = |out: &mut Vec<Worktree>, cur: &mut Option<Worktree>| {
        if let Some(w) = cur.take()
            && !w.path.as_os_str().is_empty()
        {
            out.push(w);
        }
    };
    for raw in stdout.split('\0') {
        if raw.is_empty() {
            continue;
        }
        if let Some(value) = raw.strip_prefix("worktree ") {
            flush(&mut out, &mut cur);
            cur = Some(Worktree {
                path: PathBuf::from(value),
                head: String::new(),
                branch: String::new(),
                exists: PathBuf::from(value).exists(),
                is_main: false,
                bare: false,
                prunable: false,
            });
            continue;
        }
        let Some(w) = cur.as_mut() else {
            continue;
        };
        if let Some(head) = raw.strip_prefix("HEAD ") {
            w.head = head.trim().to_string();
        } else if let Some(branch) = raw.strip_prefix("branch ") {
            w.branch = branch
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(branch.trim())
                .to_string();
        } else if raw == "detached" {
            w.branch.clear();
        } else if raw == "bare" {
            w.bare = true;
        } else if raw == "locked" {
            // keep
        } else if raw == "prunable" {
            w.prunable = true;
        }
    }
    flush(&mut out, &mut cur);
    if let Some(first) = out.first_mut() {
        first.is_main = true;
    }
    out
}
async fn list_worktrees(project: &Path) -> ApiResult<Vec<Worktree>> {
    let out = git_text(project, &["worktree", "list", "--porcelain", "-z"], 30)
        .await
        .map_err(|e| {
            i_err(
                "GIT_FAILED",
                502,
                format!("读取 Worktree 列表失败：{}", e.body.error),
                None,
            )
        })?;
    Ok(parse_worktrees(&out))
}
fn same_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let ca = a.canonicalize();
    let cb = b.canonicalize();
    match (ca, cb) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}
fn find_worktree(worktrees: &[Worktree], path: &Path) -> Option<Worktree> {
    worktrees.iter().find(|w| same_path(&w.path, path)).cloned()
}
fn is_valid_oid(value: &str) -> bool {
    let len = value.len();
    (len == 40 || len == 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn ensure_clean_worktree(directory: &Path) -> ApiResult<()> {
    let status = git_text(
        directory,
        &["status", "--porcelain=v1", "--untracked-files=all"],
        30,
    )
    .await?;
    if !status.trim().is_empty() {
        let files: Vec<String> = status
            .lines()
            .filter(|l| !l.is_empty())
            .take(40)
            .map(|s| s.to_string())
            .collect();
        return Err(conflict_d(
            "WORKTREE_DIRTY",
            format!("工作区存在未提交或未跟踪文件：{}", directory.display()),
            json!({"cwd": directory.to_string_lossy(), "files": files}),
        ));
    }
    Ok(())
}
async fn head_of(directory: &Path) -> ApiResult<String> {
    let head = git_text(directory, &["rev-parse", "HEAD"], 30)
        .await?
        .trim()
        .to_string();
    if !is_valid_oid(&head) {
        return Err(i_err(
            "GIT_HEAD_UNAVAILABLE",
            502,
            "无法读取工作区 HEAD",
            None,
        ));
    }
    Ok(head)
}
async fn find_existing_pull_request(cwd: &Path, branch: &str, base: &str) -> Option<String> {
    let args = vec![
        "pr".into(),
        "list".into(),
        "--head".into(),
        branch.into(),
        "--base".into(),
        base.into(),
        "--state".into(),
        "open".into(),
        "--json".into(),
        "url".into(),
        "--jq".into(),
        ".[0].url // \"\"".into(),
    ];
    let out = process::capture(&gh_program(), &args, cwd, None, 30)
        .await
        .ok()?;
    let url = out
        .stdout
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if url.starts_with("https://") && url.contains("/pull/") {
        Some(url)
    } else {
        None
    }
}

async fn rollback_integration(
    worktree_path: &Path,
    branch: &str,
    expected: &str,
    head: &str,
) -> ApiResult<Value> {
    if !worktree_path.is_absolute() {
        return Err(bad("回滚需要工作区绝对路径"));
    }
    if !is_valid_oid(head) {
        return Err(bad("回滚目标必须是完整提交哈希"));
    }
    let status = git_text(
        worktree_path,
        &["status", "--porcelain=v1", "--untracked-files=all"],
        30,
    )
    .await?;
    if !status.trim().is_empty() {
        return Err(conflict(
            "WORKTREE_DIRTY",
            "回滚前工作区不干净，拒绝 reset --hard",
        ));
    }
    ensure_destination(worktree_path, branch, expected).await?;
    let reset = git_ok(worktree_path, &["reset", "--keep", head], 30).await?;
    if reset.code != 0 {
        let detail = format!("{}{}", reset.stderr, reset.stdout);
        return Err(i_err(
            "ROLLBACK_FAILED",
            502,
            detail.chars().take(1000).collect::<String>(),
            None,
        ));
    }
    Ok(json!({"rolledBack": true, "worktreePath": worktree_path.to_string_lossy(), "head": head}))
}

async fn ensure_destination(path: &Path, branch: &str, expected: &str) -> ApiResult<()> {
    let current = git_text(path, &["symbolic-ref", "--short", "HEAD"], 15).await?;
    if current.trim() != branch || head_of(path).await? != expected {
        return Err(conflict(
            "WORKTREE_HEAD_CHANGED",
            "集成工作区分支或提交已变化",
        ));
    }
    ensure_clean_worktree(path).await
}
fn is_protected_branch(name: &str, goal: &Value) -> bool {
    let mut protected: HashSet<String> =
        DEFAULT_PROTECTED.iter().map(|s| (*s).to_string()).collect();
    if let Some(arr) = goal
        .pointer("/constraints/protectedBranches")
        .and_then(Value::as_array)
    {
        for v in arr {
            if let Some(s) = v.as_str() {
                let s = s.trim().to_lowercase();
                if !s.is_empty() {
                    protected.insert(s);
                }
            }
        }
    }
    protected.contains(&name.to_lowercase())
}

async fn compute_diff(cwd: &Path, base: &str, head: &str) -> ApiResult<String> {
    if !cwd.is_absolute() {
        return Err(bad("审查需要绝对工作区路径"));
    }
    let mut range = "HEAD".to_string();
    if !base.is_empty() {
        range = format!("{base}...{head}");
    } else {
        for reference in [
            "origin/HEAD",
            "origin/main",
            "origin/master",
            "main",
            "master",
            "develop",
        ] {
            let args = vec!["merge-base".into(), reference.into(), head.into()];
            if let Ok(out) = process::capture(&git_program(), &args, cwd, None, 15).await
                && out.code == 0
            {
                let merge_base = out
                    .stdout
                    .trim()
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if is_valid_oid(&merge_base) {
                    range = if head == "HEAD" {
                        merge_base
                    } else {
                        format!("{merge_base}...{head}")
                    };
                    break;
                }
            }
        }
    }
    let args = vec![
        "diff".into(),
        "--no-color".into(),
        "--no-ext-diff".into(),
        "--no-textconv".into(),
        range,
        "--".into(),
        ".".into(),
    ];
    let out = process::capture(&git_program(), &args, cwd, None, 30).await?;
    if out.code != 0 {
        let detail = format!("{}{}", out.stderr, out.stdout);
        return Err(i_err(
            "GIT_FAILED",
            502,
            detail.chars().take(1000).collect::<String>(),
            None,
        ));
    }
    Ok(out.stdout)
}

fn is_valid_branch_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 200 {
        return false;
    }
    if name.starts_with('-')
        || name.starts_with('.')
        || name.ends_with('.')
        || name.ends_with('/')
        || name.ends_with(".lock")
    {
        return false;
    }
    if name.contains("..") || name.contains("@{") || name.contains("//") || name.contains("\\") {
        return false;
    }
    if name.chars().any(|c| {
        c.is_control()
            || c == ' '
            || c == '~'
            || c == '^'
            || c == ':'
            || c == '?'
            || c == '*'
            || c == '['
    }) {
        return false;
    }
    true
}

async fn review_diff_via_service(
    state: &AppState,
    cwd: &Path,
    diff: &str,
    executor: &str,
) -> ApiResult<Value> {
    if diff.trim().is_empty() {
        return Err(conflict("NO_DIFF_REVIEW", "没有可供审查的代码差异"));
    }
    if diff.chars().count() > MAX_REVIEW_DIFF {
        return Err(conflict_d(
            "DIFF_TOO_LARGE",
            format!("差异超过独立审查上限（{MAX_REVIEW_DIFF} 字符），请拆分变更"),
            json!({"limit": MAX_REVIEW_DIFF, "actual": diff.chars().count()}),
        ));
    }
    let body = json!({
        "path": cwd.to_string_lossy(),
        "diff": diff,
        "executor": executor,
    });
    let review = crate::review_diff::handle(state, &axum::http::Method::POST, &body).await?;
    let verdict = review.get("verdict").and_then(Value::as_str).unwrap_or("");
    let approved = review
        .get("approved")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let independent = review
        .pointer("/reviewer/independentProvider")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !approved || verdict != "approve" || !independent {
        let summary = review
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("发现阻塞问题");
        return Err(conflict_d(
            "INTEGRATION_REVIEW_REJECTED",
            format!("独立评审未通过：{summary}"),
            json!({"review": review}),
        ));
    }
    Ok(review)
}

async fn merge_source(
    destination: &Path,
    source: &SourceInfo,
    expected_head: &str,
) -> ApiResult<(String, bool)> {
    // Preflight: simulate merge-tree to detect conflict without touching worktree state.
    let base = expected_head;
    let merge_tree = process::capture(
        &git_program(),
        &[
            "merge-tree".into(),
            "--write-tree".into(),
            "--name-only".into(),
            "--no-messages".into(),
            "-z".into(),
            base.into(),
            source.source_head.clone(),
        ],
        destination,
        None,
        30,
    )
    .await?;
    if merge_tree.code != 0 {
        // conflict or error: parse conflict paths if present
        let names: Vec<String> = merge_tree
            .stdout
            .split('\0')
            .filter(|s| !s.is_empty())
            .skip(1)
            .take(20)
            .map(|s| s.to_string())
            .collect();
        if !names.is_empty() || merge_tree.code == 1 {
            return Err(conflict_d(
                "INTEGRATION_CONFLICT",
                format!(
                    "步骤「{}」与集成分支存在冲突：{}",
                    source.title,
                    names.iter().take(8).cloned().collect::<Vec<_>>().join(", ")
                ),
                json!({"stepId": source.step_id, "conflicts": names, "conflictCount": names.len()}),
            ));
        }
        let detail = format!("{}{}", merge_tree.stderr, merge_tree.stdout);
        return Err(i_err(
            "GIT_FAILED",
            502,
            detail.chars().take(1000).collect::<String>(),
            None,
        ));
    }

    // Ensure HEAD unchanged before mutating (simple guard).
    let current = head_of(destination).await?;
    if current != expected_head {
        return Err(conflict_d(
            "WORKTREE_HEAD_CHANGED",
            "集成工作区 HEAD 已变化，请重试",
            json!({"expected": expected_head, "actual": current}),
        ));
    }

    // Perform actual merge (no-ff not required by JS default false; JS uses --no-ff? JS passes noFf:false => no --no-ff).
    let msg = format!("AgentSplit L3: {}", source.title);
    let msg: String = msg.chars().take(500).collect();
    let merge = process::capture(
        &git_program(),
        &[
            "merge".into(),
            "--no-edit".into(),
            "-m".into(),
            msg,
            source.source_head.clone(),
        ],
        destination,
        None,
        120,
    )
    .await?;
    if merge.code != 0 {
        // Abort on conflict/failure to keep worktree clean.
        let _ = git_ok(destination, &["merge", "--abort"], 30).await;
        let detail = format!("{}{}", merge.stderr, merge.stdout);
        let lower = detail.to_lowercase();
        if lower.contains("conflict") {
            return Err(conflict_d(
                "INTEGRATION_CONFLICT",
                format!("步骤「{}」与集成分支存在冲突", source.title),
                json!({"stepId": source.step_id}),
            ));
        }
        return Err(i_err(
            "GIT_FAILED",
            502,
            detail.chars().take(1000).collect::<String>(),
            None,
        ));
    }
    let new_head = head_of(destination).await?;
    let merged = new_head != expected_head;
    Ok((new_head, merged))
}
#[derive(Clone, Debug)]
struct SourceInfo {
    step_id: String,
    title: String,

    source_head: String,
    branch: String,
    agent_id: String,
    model: String,
}

fn string_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

pub(super) async fn integrate(
    state: &AppState,
    goal: &Value,
    run: &Value,
    plan: &Value,
    tasks: &[Value],
) -> ApiResult<Value> {
    if goal.pointer("/policy/riskTier").and_then(Value::as_str) != Some("L3")
        || run.pointer("/policy/riskTier").and_then(Value::as_str) != Some("L3")
    {
        return Err(conflict("L3_REQUIRED", "只有 L3 全自主运行允许自动集成"));
    }
    let integration = run
        .get("policy")
        .and_then(|p| p.get("integration"))
        .or_else(|| goal.get("policy").and_then(|p| p.get("integration")))
        .cloned()
        .unwrap_or(Value::Null);
    let branch = normalize_rel(
        integration
            .get("branch")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
    );
    let base = integration
        .get("base")
        .and_then(Value::as_str)
        .unwrap_or("main")
        .trim()
        .to_string();
    let base = if base.is_empty() {
        "main".to_string()
    } else {
        base
    };
    let open_pr = integration
        .get("openPr")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_valid_branch_name(&base) {
        return Err(bad("基线分支名不合法"));
    }
    if branch.is_empty() {
        return Err(bad("L3 集成需要显式填写集成分支"));
    }
    if !is_valid_branch_name(&branch) {
        return Err(bad(format!("集成分支名不合法：{branch}")));
    }
    if branch == base {
        return Err(bad("集成分支不能与基线分支相同"));
    }
    if is_protected_branch(&branch, goal) {
        return Err(i_err(
            "PROTECTED_BRANCH",
            403,
            format!("集成分支 {branch} 属于保护分支，L3 不会直接修改它"),
            None,
        ));
    }
    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .ok_or_else(|| conflict("INVALID_PLAN", "计划没有步骤"))?;
    if steps.is_empty() {
        return Err(conflict("INVALID_PLAN", "计划没有步骤"));
    }

    let project_path = PathBuf::from(
        goal.get("projectPath")
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    if !project_path.is_absolute() {
        return Err(bad("目标工程目录无效"));
    }
    let project_path = project_path.canonicalize().unwrap_or(project_path);

    let base_ref = format!("{base}^{{commit}}");
    let base_head_out = process::capture(
        &git_program(),
        &["rev-parse".into(), "--verify".into(), base_ref.clone()],
        &project_path,
        None,
        30,
    )
    .await
    .map_err(|e| {
        i_err(
            "INTEGRATION_BASE_UNAVAILABLE",
            409,
            format!("无法解析基线分支 {base}：{}", e.body.error),
            None,
        )
    })?;
    if base_head_out.code != 0 {
        let detail = format!("{}{}", base_head_out.stderr, base_head_out.stdout);
        return Err(i_err(
            "INTEGRATION_BASE_UNAVAILABLE",
            409,
            format!("无法解析基线分支 {base}：{}", detail.trim()),
            None,
        ));
    }
    let base_head = base_head_out
        .stdout
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if !is_valid_oid(&base_head) {
        return Err(i_err(
            "INTEGRATION_BASE_UNAVAILABLE",
            409,
            "基线提交无效",
            None,
        ));
    }

    // Build forbidden + sources
    let mut forbidden = normalize_list(goal.pointer("/constraints/forbiddenPaths"));
    for step in steps {
        forbidden.extend(normalize_list(step.pointer("/scope/forbidden")));
        forbidden.extend(normalize_list(step.pointer("/scope/forbiddenPaths")));
    }
    let task_by_id: std::collections::HashMap<String, Value> = tasks
        .iter()
        .filter_map(|t| {
            t.get("id")
                .and_then(Value::as_str)
                .map(|id| (id.to_string(), t.clone()))
        })
        .collect();
    let run_steps = run
        .get("steps")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let worktree_listing = list_worktrees(&project_path).await?;

    let mut sources: Vec<SourceInfo> = Vec::new();
    let mut commands: Vec<String> = Vec::new();

    for step_def in steps {
        let sid = string_field(step_def, "id");
        let title = step_def
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(&sid)
            .to_string();
        let state_v = run_steps.get(&sid).cloned().unwrap_or(Value::Null);
        let status = state_v.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "done" {
            return Err(conflict_d(
                "STEP_NOT_DONE",
                format!("步骤「{title}」尚未完成"),
                json!({"stepId": sid}),
            ));
        }
        if step_def
            .get("risk")
            .and_then(Value::as_str)
            .unwrap_or("low")
            != "low"
        {
            return Err(conflict_d(
                "STEP_RISK_NOT_LOW",
                format!("步骤「{title}」不是低风险，L3 拒绝自动集成"),
                json!({"stepId": sid}),
            ));
        }
        if step_def
            .pointer("/acceptance/manualGate")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return Err(conflict_d(
                "MANUAL_GATE_REQUIRED",
                format!("步骤「{title}」是人工验收，L3 不能自动集成"),
                json!({"stepId": sid}),
            ));
        }
        let verify_commands: Vec<String> = step_def
            .pointer("/acceptance/commands")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if verify_commands.is_empty() {
            return Err(conflict_d(
                "VERIFY_REQUIRED",
                format!("步骤「{title}」没有机器验收命令"),
                json!({"stepId": sid}),
            ));
        }
        if state_v.pointer("/verification/ok").and_then(Value::as_bool) != Some(true) {
            return Err(conflict_d(
                "STEP_VERIFY_REQUIRED",
                format!("步骤「{title}」尚未通过机器验收"),
                json!({"stepId": sid}),
            ));
        }
        commands.extend(verify_commands);
        if step_def
            .get("isolation")
            .and_then(Value::as_str)
            .unwrap_or("shared")
            != "worktree"
        {
            return Err(conflict_d(
                "WORKTREE_REQUIRED",
                format!("步骤「{title}」不是 worktree 隔离，L3 拒绝自动集成"),
                json!({"stepId": sid}),
            ));
        }
        let task_id = state_v
            .get("taskId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let task = task_by_id.get(&task_id).cloned().unwrap_or(Value::Null);
        let wt_raw = task
            .get("worktreePath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let worktree_path = PathBuf::from(wt_raw);
        if wt_raw.is_empty() || !worktree_path.is_absolute() {
            return Err(conflict_d(
                "WORKTREE_REQUIRED",
                format!("步骤「{title}」缺少已分配的 worktree"),
                json!({"stepId": sid}),
            ));
        }
        let worktree_path = worktree_path.canonicalize().unwrap_or(worktree_path);
        let tree = find_worktree(&worktree_listing, &worktree_path)
            .filter(|t| t.exists && !t.is_main && !t.bare && !t.prunable);
        let Some(tree) = tree else {
            return Err(conflict_d(
                "WORKTREE_INVALID",
                format!("步骤工作区不是有效的链接 Worktree：{}", wt_raw),
                json!({"stepId": sid}),
            ));
        };
        let task_branch = task.get("branch").and_then(Value::as_str).unwrap_or("");
        if !tree.branch.is_empty() && !task_branch.is_empty() && tree.branch != task_branch {
            return Err(conflict_d(
                "WORKTREE_BRANCH_MISMATCH",
                "步骤工作区的分支已变化，拒绝自动集成",
                json!({"stepId": sid}),
            ));
        }
        ensure_clean_worktree(&worktree_path).await?;
        let source_head = head_of(&worktree_path).await?;
        let diff_range = format!("{base_head}...{source_head}");
        let changed_text = git_text(
            &worktree_path,
            &[
                "diff",
                "--name-only",
                "--no-renames",
                "-z",
                &diff_range,
                "--",
                ".",
            ],
            30,
        )
        .await?;
        let changed_files: Vec<String> = changed_text
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(normalize_rel)
            .collect();
        let allowed = normalize_list(step_def.pointer("/scope/paths"));
        if allowed.is_empty() {
            return Err(conflict_d(
                "INTEGRATION_SCOPE_REQUIRED",
                format!("步骤「{title}」未限制修改范围，L3 拒绝自动集成"),
                json!({"stepId": sid}),
            ));
        }
        for file in &changed_files {
            if hits_forbidden(file, &forbidden) {
                return Err(conflict_d(
                    "INTEGRATION_SCOPE_VIOLATION",
                    format!("步骤「{title}」修改了禁止路径：{file}"),
                    json!({"stepId": sid, "file": file}),
                ));
            }
            if !covered_by(file, &allowed) {
                return Err(conflict_d(
                    "INTEGRATION_SCOPE_VIOLATION",
                    format!("步骤「{title}」修改了 scope 之外的路径：{file}"),
                    json!({"stepId": sid, "file": file}),
                ));
            }
        }
        sources.push(SourceInfo {
            step_id: sid,
            title,

            source_head,
            branch: if !tree.branch.is_empty() {
                tree.branch.clone()
            } else {
                task_branch.to_string()
            },
            agent_id: task
                .get("agentId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            model: task
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        });
    }
    // Dedup commands preserving order.
    let mut unique_commands: Vec<String> = Vec::new();
    for c in commands {
        if !unique_commands.iter().any(|x| x == &c) {
            unique_commands.push(c);
        }
    }

    // Resolve or create destination integration worktree.
    let destination = worktree_listing
        .iter()
        .find(|w| w.exists && !w.is_main && !w.bare && !w.prunable && w.branch == branch)
        .cloned();
    let destination_path = if let Some(dest) = destination {
        dest.path
    } else {
        // Create integration worktree using git CLI directly (safe, no JS shell).
        let target = default_worktree_path(&project_path, &branch);
        if target.exists() {
            return Err(conflict_d(
                "TARGET_EXISTS",
                format!("目标目录已存在：{}", target.display()),
                json!({"path": target.display().to_string()}),
            ));
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| bad(format!("无法创建父目录：{e}")))?;
        }
        let target_s = target.to_string_lossy().to_string();
        // Check branch exists locally.
        let branch_exists = git_ok(
            &project_path,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
            15,
        )
        .await
        .map(|r| r.code == 0)
        .unwrap_or(false);
        let add = if branch_exists {
            git_ok(&project_path, &["worktree", "add", &target_s, &branch], 120).await?
        } else {
            git_ok(
                &project_path,
                &["worktree", "add", "-b", &branch, &target_s, &base],
                120,
            )
            .await?
        };
        if add.code != 0 {
            let detail = format!("{}{}", add.stderr, add.stdout);
            return Err(i_err(
                "INTEGRATION_WORKTREE_FAILED",
                502,
                format!(
                    "无法创建集成分支工作区：{}",
                    detail.trim().chars().take(800).collect::<String>()
                ),
                None,
            ));
        }
        target
    };
    let destination_path = destination_path.canonicalize().unwrap_or(destination_path);

    ensure_clean_worktree(&destination_path).await?;
    let before_head = head_of(&destination_path).await?;
    let mut current_head = before_head.clone();
    let mut merged_any = current_head != base_head;
    let mut published = false;
    let mut merges: Vec<Value> = Vec::new();

    let result: ApiResult<Value> = async {
        for source in &sources {
            ensure_destination(&destination_path,&branch,&current_head).await?;
            let (new_head, merged) = merge_source(&destination_path, source, &current_head).await?;
            if merged {
                current_head = new_head.clone();
                merged_any = true;
            }
            merges.push(json!({
                "stepId": source.step_id,
                "sourceBranch": source.branch,
                "sourceHead": source.source_head,
                "head": new_head,
                "alreadyUpToDate": !merged,
            }));
        }

        if !merged_any {
            return Err(conflict("NOTHING_TO_INTEGRATE", "所有步骤都没有可合并的新提交"));
        }

        let verification = verify::run_verification(&destination_path, &unique_commands, Some(120_000.0)).await?;
        if verification.get("ok").and_then(Value::as_bool) != Some(true) {
            let failed = verification.get("checks").and_then(Value::as_array)
                .and_then(|arr| arr.iter().find(|c| c.get("ok").and_then(Value::as_bool) == Some(false)));
            let cmd = failed.and_then(|f| f.get("command")).and_then(Value::as_str).unwrap_or("验证未通过");
            return Err(conflict_d("INTEGRATION_VERIFY_FAILED", format!("集成分支验收失败：{cmd}"), json!({"verification": verification})));
        }

        ensure_destination(&destination_path,&branch,&current_head).await?;
        let diff = compute_diff(&destination_path, &base_head, &current_head).await?;
        let executor = sources.iter().map(|s| {
            if s.model.is_empty() { if s.agent_id.is_empty() { "unknown".to_string() } else { s.agent_id.clone() } }
            else { format!("{}:{}", if s.agent_id.is_empty() { "unknown" } else { &s.agent_id }, s.model) }
        }).collect::<Vec<_>>().join(",");
        let review = review_diff_via_service(state, &destination_path, &diff, &executor).await?;

        let mut pr: Value = Value::Null;
        if open_pr {
            let existing = find_existing_pull_request(&destination_path, &branch, &base).await;
            ensure_destination(&destination_path,&branch,&current_head).await?;
            let latest=state.autonomy.get_run(state,run["id"].as_str().unwrap_or_default()).await?;
            if latest["status"]!="running" || latest["planRevision"]!=run["planRevision"]{return Err(conflict("RUN_CONFLICT","运行已暂停、取消或变更，拒绝推送"));}
            let push = process::capture(&git_program(), &["push".into(),"origin".into(),format!("{current_head}:refs/heads/{branch}")], &destination_path,None,120).await?;
            if push.code != 0 {
                let detail = format!("{}{}", push.stderr, push.stdout);
                return Err(i_err("INTEGRATION_PR_FAILED", 502, format!("推送集成分支失败：{}", detail.trim().chars().take(800).collect::<String>()), None));
            }
            published = true;
            let pushed = json!({"pushed": true, "branch": branch});
            let created = if let Some(url) = existing {
                json!({"ok": true, "url": url, "branch": branch, "existing": true})
            } else {
                // Create PR via gh. Safe args, no shell.
                let pr_title = format!("AgentSplit L3: {}", goal.get("title").and_then(Value::as_str).unwrap_or("集成变更"));
                let pr_title: String = pr_title.chars().take(250).collect();
                let body = format!("由 AgentSplit L3 自主集成（集成分支 {}，基线 {}）。\n\n独立评审：{}\n验收：{}", branch, base, review.get("summary").and_then(Value::as_str).unwrap_or("通过"), unique_commands.join("; "));
                let args = vec!["pr".into(), "create".into(), "--base".into(), base.clone(), "--head".into(), branch.clone(), "--title".into(), pr_title, "--body".into(), body];
                let out = process::capture(&gh_program(), &args, &destination_path, None, 60).await;
                match out {
                    Ok(r) if r.code == 0 => {
                        let url = r.stdout.trim().lines().next().unwrap_or("").trim().to_string();
                        json!({"ok": true, "url": url, "branch": branch})
                    }
                    Ok(r) => {
                        let detail = format!("{}{}", r.stderr, r.stdout);
                        // recover if PR already exists
                        if let Some(url) = find_existing_pull_request(&destination_path, &branch, &base).await {
                            json!({"ok": true, "url": url, "branch": branch, "recovered": true})
                        } else {
                            return Err(i_err("INTEGRATION_PR_FAILED", 502, format!("已推送集成分支，但创建 PR 失败：{}", detail.trim().chars().take(800).collect::<String>()), Some(json!({"pushed": pushed}))));
                        }
                    }
                    Err(e) => {
                        if let Some(url) = find_existing_pull_request(&destination_path, &branch, &base).await {
                            json!({"ok": true, "url": url, "branch": branch, "recovered": true})
                        } else {
                            return Err(i_err("INTEGRATION_PR_FAILED", 502, format!("已推送集成分支，但创建 PR 失败：{}", e.body.error), Some(json!({"pushed": pushed}))));
                        }
                    }
                }
            };
            let mut merged_pr = pushed.as_object().cloned().unwrap_or_default();
            if let Some(obj) = created.as_object() { for (k,v) in obj { merged_pr.insert(k.clone(), v.clone()); } }
            pr = Value::Object(merged_pr);
        }


        Ok(json!({
            "ok": true,
            "status": "merged",
            "branch": branch,
            "base": base,
            "worktreePath": destination_path.to_string_lossy(),
            "beforeHead": before_head,
            "head": current_head,
            "merges": merges,
            "verification": verification,
            "review": review,
            "reviews": [review],
            "pr": pr,
            "rollback": { "branch": branch, "worktreePath": destination_path.to_string_lossy(), "head": before_head }
        }))
    }.await;

    match result {
        Ok(v) => Ok(v),
        Err(e) => {
            if before_head != current_head
                && !published
                && let Err(failure) =
                    rollback_integration(&destination_path, &branch, &current_head, &before_head)
                        .await
            {
                return Err(conflict_d(
                    "ROLLBACK_FAILED",
                    format!("{}；回滚失败：{}", e.body.error, failure.body.error),
                    json!({"beforeHead":before_head,"head":current_head,"branch":branch,"worktreePath":destination_path}),
                ));
            }
            Err(e)
        }
    }
}

fn default_worktree_path(git_root: &Path, branch: &str) -> PathBuf {
    let repo_name = git_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("repo");
    let mut slug: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    while slug.starts_with('-') || slug.starts_with('.') {
        slug.remove(0);
    }
    while slug.ends_with('-') || slug.ends_with('.') {
        slug.pop();
    }
    if slug.len() > 60 {
        slug.truncate(60);
    }
    if slug.is_empty() {
        slug = "worktree".to_string();
    }
    let parent = git_root.parent().unwrap_or(git_root);
    parent.join(format!("{repo_name}-worktrees")).join(slug)
}
