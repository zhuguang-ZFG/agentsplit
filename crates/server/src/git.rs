//! Native Git operations, with literal paths and serialized mutations.
mod stash;
use crate::{
    ApiError, ApiResult, AppState, process,
    routes::{Query, text},
    state::display_path,
};
use axum::http::Method;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|s| (*s).into()).collect()
}
async fn run(root: &Path, args: &[String], input: Option<&str>) -> ApiResult<process::Captured> {
    process::capture(
        &std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into()),
        args,
        root,
        input,
        90,
    )
    .await
}
async fn git(root: &Path, args: &[&str]) -> ApiResult<String> {
    checked(root, &strings(args), None).await
}
async fn checked(root: &Path, args: &[String], input: Option<&str>) -> ApiResult<String> {
    let result = run(root, args, input).await?;
    if result.code != 0 {
        let detail = format!("{}{}", result.stderr, result.stdout);
        let (status, code) = if detail.contains("nothing to commit") {
            (409, "NOTHING_TO_COMMIT")
        } else if detail.to_lowercase().contains("conflict") {
            (409, "GIT_CONFLICT")
        } else {
            (502, "GIT_FAILED")
        };
        return Err(ApiError::new(
            status,
            code,
            detail.chars().take(1000).collect::<String>(),
        ));
    }
    Ok(result.stdout)
}
pub(crate) async fn root(directory: &Path) -> ApiResult<PathBuf> {
    let result = run(directory, &strings(&["rev-parse", "--show-toplevel"]), None).await?;
    if result.code != 0 {
        return Err(ApiError::new(400, "NOT_GIT", "当前工程不是 Git 仓库"));
    }
    Ok(PathBuf::from(result.stdout.trim()).canonicalize()?)
}
fn file(root: &Path, raw: &str) -> ApiResult<String> {
    let path = Path::new(raw);
    if raw.is_empty()
        || raw.contains('\0')
        || raw.contains(':')
        || path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(ApiError::new(400, "INVALID_FILE", "只接受仓库内的相对路径"));
    }
    if path
        .components()
        .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git"))
    {
        return Err(ApiError::new(400, "INVALID_FILE", "不能修改 Git 元数据"));
    }
    let target = root.join(path);
    let mut ancestor = target.as_path();
    while !target_exists(ancestor)? {
        ancestor = ancestor.parent().ok_or_else(ApiError::not_found)?;
    }
    let real = ancestor
        .canonicalize()
        .map_err(|_| ApiError::new(400, "INVALID_FILE", "无法验证文件路径"))?;
    if !real.starts_with(root) {
        return Err(ApiError::new(400, "INVALID_FILE", "文件路径超出仓库范围"));
    }
    Ok(raw.into())
}
fn argument(raw: &str, kind: &str) -> ApiResult<String> {
    if raw.is_empty()
        || raw.len() > 300
        || raw.starts_with('-')
        || raw.chars().any(char::is_control)
    {
        return Err(ApiError::invalid(format!("Invalid {kind}")));
    }
    Ok(raw.into())
}
async fn branch(root: &Path, name: &str) -> ApiResult<String> {
    let name = argument(name, "branch")?;
    if name.starts_with('@')
        || run(
            root,
            &strings(&["check-ref-format", "--branch", &name]),
            None,
        )
        .await?
        .code
            != 0
    {
        return Err(ApiError::new(400, "INVALID_BRANCH", "分支名不合法"));
    }
    Ok(name)
}
fn cut(raw: &str, max: usize) -> (&str, bool) {
    let mut end = raw.len().min(max);
    while !raw.is_char_boundary(end) {
        end -= 1;
    }
    (&raw[..end], end < raw.len())
}
pub(crate) async fn changes(project: &Path, root: &Path) -> ApiResult<Value> {
    let raw = git(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    )
    .await?;
    let mut entries = raw.split('\0');
    let mut changes = Vec::new();
    let (mut total, mut staged_count, mut unstaged_count, mut untracked_count) = (0, 0, 0, 0);
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let x = entry.as_bytes()[0] as char;
        let y = entry.as_bytes()[1] as char;
        let old_path = if matches!(x, 'R' | 'C') {
            entries.next()
        } else {
            None
        };
        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ';
        let unstaged = !untracked && y != ' ';
        total += 1;
        staged_count += usize::from(staged);
        unstaged_count += usize::from(unstaged);
        untracked_count += usize::from(untracked);
        let status = if untracked {
            "untracked"
        } else if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
            "conflicted"
        } else {
            match if y == ' ' { x } else { y } {
                'A' => "added",
                'D' => "deleted",
                'R' => "renamed",
                'C' => "copied",
                'T' => "typechange",
                _ => "modified",
            }
        };
        if changes.len() < 500 {
            changes.push(json!({"path":&entry[3..],"oldPath":old_path,"status":status,"indexStatus":x.to_string(),"worktreeStatus":y.to_string(),"staged":staged,"unstaged":unstaged,"untracked":untracked}));
        }
    }
    Ok(
        json!({"projectPath":display_path(project),"gitRoot":display_path(root),"isGit":true,"changes":changes,"counts":{"total":total,"staged":staged_count,"unstaged":unstaged_count,"untracked":untracked_count},"truncated":total>500}),
    )
}
async fn branches(project: &Path, root: &Path) -> ApiResult<Value> {
    let current = git(root, &["branch", "--show-current"])
        .await?
        .trim()
        .to_string();
    let refs = git(root, &["for-each-ref", "--format=%(refname)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(objectname:short)%00%(committerdate:iso8601)", "refs/heads", "refs/remotes"]).await?;
    let (mut local, mut remote) = (Vec::new(), Vec::new());
    for line in refs.lines() {
        let p: Vec<_> = line.split('\0').collect();
        if p.len() < 6 {
            continue;
        }
        if p[0].starts_with("refs/heads/") {
            let count = |prefix: &str| {
                p[3].split(prefix)
                    .nth(1)
                    .and_then(|s| s.split([',', ' ']).next())
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0)
            };
            local.push(json!({"name":p[1],"current":p[1]==current,"upstream":if p[2].is_empty(){Value::Null}else{json!(p[2])},"ahead":count("ahead "),"behind":count("behind "),"gone":p[3].contains("gone"),"hash":p[4],"date":p[5]}));
        } else if !p[0].ends_with("/HEAD")
            && let Some((name, b)) = p[1].split_once('/')
        {
            remote.push(json!({"name":p[1],"remote":name,"branch":b,"hash":p[4],"date":p[5]}));
        }
    }
    let detached = current.is_empty();
    Ok(
        json!({"projectPath":display_path(project),"gitRoot":display_path(root),"isGit":true,"current":if detached{Value::Null}else{json!(current)},"detached":detached,"local":local.into_iter().take(200).collect::<Vec<_>>(),"remote":remote.into_iter().take(200).collect::<Vec<_>>()}),
    )
}
async fn diff(root: &Path, raw: &str, staged: bool) -> ApiResult<Value> {
    let relative = file(root, raw)?;
    let mut args = strings(&["diff", "--no-color", "--no-ext-diff", "--no-textconv"]);
    if staged {
        args.push("--cached".into());
    }
    args.extend(strings(&["--", &relative]));
    let mut raw = checked(root, &args, None).await?;
    let mut untracked = false;
    let mut binary = raw.contains("Binary files ");
    let mut truncated = false;
    if raw.is_empty()
        && !staged
        && root.join(&relative).is_file()
        && run(
            root,
            &strings(&["ls-files", "--error-unmatch", "--", &relative]),
            None,
        )
        .await?
        .code
            != 0
    {
        use tokio::io::AsyncReadExt;
        let mut bytes = Vec::new();
        tokio::fs::File::open(root.join(&relative))
            .await?
            .take(256 * 1024 + 1)
            .read_to_end(&mut bytes)
            .await?;
        untracked = true;
        binary = bytes.contains(&0);
        truncated = bytes.len() > 256 * 1024;
        bytes.truncate(256 * 1024);
        if binary {
            raw = format!("Binary file {relative}");
        } else {
            let content = String::from_utf8_lossy(&bytes);
            raw = format!(
                "diff --git a/{relative} b/{relative}\nnew file mode 100644\n--- /dev/null\n+++ b/{relative}\n@@ -0,0 +1,{} @@\n",
                content.lines().count()
            );
            for line in content.lines() {
                raw.push('+');
                raw.push_str(line);
                raw.push('\n');
            }
        }
    }
    let hash = format!("{:x}", Sha256::digest(raw.as_bytes()));
    let (raw, cut) = cut(&raw, 512 * 1024);
    truncated |= cut;
    Ok(
        json!({"gitRoot":display_path(root),"file":relative,"staged":staged,"diff":raw,"diffHash":if truncated {Value::Null}else{json!(hash)},"binary":binary,"untracked":untracked,"truncated":truncated}),
    )
}
async fn stashes(root: &Path) -> ApiResult<Value> {
    let raw = git(
        root,
        &["stash", "list", "--format=%gd%x00%H%x00%aI%x00%gs%x1e"],
    )
    .await?;
    let stashes: Vec<_> = raw
        .split('\u{1e}')
        .filter_map(|r| {
            let p: Vec<_> = r.trim().split('\0').collect();
            if p.len() < 4 {
                return None;
            }
            let index = p[0]
                .strip_prefix("stash@{")?
                .strip_suffix('}')?
                .parse::<usize>()
                .ok()?;
            Some(json!({"ref":p[0],"index":index,"hash":p[1],"date":p[2],"message":p[3]}))
        })
        .take(100)
        .collect();
    Ok(json!(stashes))
}
pub(crate) async fn worktrees_for(project: &Path) -> ApiResult<Value> {
    match root(project).await {
        Ok(root) => worktrees(project, &root).await,
        Err(error) if error.body.code.as_deref() == Some("NOT_GIT") => Ok(
            json!({"projectPath":display_path(project),"gitRoot":Value::Null,"isGit":false,"worktrees":[]}),
        ),
        Err(error) => Err(error),
    }
}
fn path_key(raw: &str) -> String {
    let mut text = raw.replace('\\', "/");
    if cfg!(windows)
        && let Some(stripped) = text.strip_prefix("//?/")
    {
        text = stripped.to_string();
    }
    let bytes = text.as_bytes();
    let (prefix, rest) = if cfg!(windows)
        && bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
    {
        (text[..2].to_lowercase(), &text[2..])
    } else if text.starts_with('/') {
        ("/".to_string(), text.as_str())
    } else {
        (String::new(), text.as_str())
    };
    let mut parts = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(if cfg!(windows) {
                value.to_lowercase()
            } else {
                value.to_string()
            }),
        }
    }
    if prefix == "/" {
        format!("/{}", parts.join("/"))
    } else if prefix.is_empty() {
        parts.join("/")
    } else {
        format!("{prefix}/{}", parts.join("/"))
    }
}
fn path_inside(parent: &str, child: &str) -> bool {
    let parent = path_key(parent);
    let child = path_key(child);
    if parent.is_empty() || child.is_empty() {
        return false;
    }
    let trimmed = parent.trim_end_matches('/');
    if trimmed.is_empty() {
        return child.starts_with('/');
    }
    child == parent || child == trimmed || child.starts_with(&format!("{trimmed}/"))
}
fn target_exists(path: &Path) -> std::io::Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}
fn default_worktree_path(root: &Path, branch: &str) -> PathBuf {
    let repo_name = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "repo".into());
    let mut slug = String::new();
    for character in branch.trim().chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
            slug.push(character);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let trimmed = slug.trim_matches(|character| character == '-' || character == '.');
    let slug: String = trimmed.chars().take(60).collect();
    let slug = if slug.is_empty() {
        "worktree".to_string()
    } else {
        slug
    };
    root.parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{repo_name}-worktrees"))
        .join(slug)
}
fn canonicalize_target(target: &Path) -> ApiResult<PathBuf> {
    let mut current = target.to_path_buf();
    let mut tail = Vec::new();
    loop {
        match std::fs::canonicalize(&current) {
            Ok(real) => {
                let mut result = real;
                for part in tail.into_iter().rev() {
                    result.push(part);
                }
                return Ok(result);
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                let Some(parent) = current.parent().map(Path::to_path_buf) else {
                    return Ok(target.to_path_buf());
                };
                if parent == current {
                    return Ok(target.to_path_buf());
                }
                if let Some(name) = current.file_name() {
                    tail.push(name.to_os_string());
                }
                current = parent;
            }
            Err(error) => {
                return Err(ApiError::new(
                    400,
                    "INVALID_TARGET",
                    format!("无法解析目标目录：{error}"),
                ));
            }
        }
    }
}
fn command_failure(stderr: &str, stdout: &str) -> String {
    let text = format!("{stderr}\n{stdout}");
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let tail = lines
        .iter()
        .rev()
        .take(3)
        .rev()
        .copied()
        .collect::<Vec<_>>();
    let detail = if tail.is_empty() {
        "未知错误".to_string()
    } else {
        tail.join(" | ")
    };
    detail.chars().take(500).collect()
}
pub(crate) async fn create_worktree(project: &Path, branch: &str, base: &str) -> ApiResult<Value> {
    create_worktree_at(project, branch, base, None).await
}
fn expand_target_path(raw: &str) -> String {
    let text = raw.trim();
    if text.is_empty() {
        return String::new();
    }
    if text == "~" || text.starts_with("~/") || text.starts_with("~\\") {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .or_else(dirs::home_dir);
        if let Some(home) = home
            && !home.as_os_str().is_empty()
        {
            let suffix = text[1..].trim_start_matches(['/', '\\']);
            return if suffix.is_empty() {
                home.to_string_lossy().into_owned()
            } else {
                home.join(suffix).to_string_lossy().into_owned()
            };
        }
    }
    text.to_string()
}
fn normalize_absolute(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => output.push(prefix.as_os_str()),
            Component::RootDir => output.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if output.file_name().is_some() {
                    output.pop();
                }
            }
            Component::Normal(part) => output.push(part),
        }
    }
    output
}
pub(crate) async fn create_worktree_at(
    project: &Path,
    branch: &str,
    base: &str,
    target_path: Option<&str>,
) -> ApiResult<Value> {
    let root = root(project).await?;
    let branch = branch.trim();
    if branch.is_empty()
        || branch.chars().count() > 200
        || branch
            .chars()
            .any(|character| (character as u32) <= 0x1f || character == '\u{7f}')
    {
        return Err(ApiError::new(400, "INVALID_BRANCH", "分支名不合法"));
    }
    let checked = run(
        &root,
        &strings(&["check-ref-format", "--branch", branch]),
        None,
    )
    .await;
    if !checked.is_ok_and(|result| result.code == 0) {
        return Err(ApiError::new(
            400,
            "INVALID_BRANCH",
            format!("分支名不合法：{branch}"),
        ));
    }
    let base = base.trim();
    if !base.is_empty() {
        if base.chars().count() > 200
            || base
                .chars()
                .any(|character| (character as u32) <= 0x1f || character == '\u{7f}')
            || base.starts_with('-')
        {
            return Err(ApiError::new(400, "INVALID_BASE", "基准引用不合法"));
        }
        let resolved = run(
            &root,
            &strings(&[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{base}^{{commit}}"),
            ]),
            None,
        )
        .await;
        if !resolved.is_ok_and(|result| result.code == 0) {
            return Err(ApiError::new(
                400,
                "INVALID_BASE",
                format!("基准引用不存在或不是提交：{base}"),
            ));
        }
    }
    let mut target = if let Some(raw) = target_path {
        let expanded = expand_target_path(raw);
        if expanded.is_empty() {
            default_worktree_path(&root, branch)
        } else {
            let candidate = PathBuf::from(expanded);
            if !candidate.is_absolute() {
                return Err(ApiError::new(
                    400,
                    "INVALID_TARGET",
                    "Worktree 目标目录必须是绝对路径",
                ));
            }
            normalize_absolute(&candidate)
        }
    } else {
        default_worktree_path(&root, branch)
    };
    if target
        .to_string_lossy()
        .chars()
        .any(|character| (character as u32) <= 0x1f || character == '\u{7f}')
    {
        return Err(ApiError::new(
            400,
            "INVALID_TARGET",
            "Worktree 目标目录不合法",
        ));
    }
    if target_exists(&target).map_err(|error| {
        ApiError::new(400, "INVALID_TARGET", format!("无法检查目标目录：{error}"))
    })? {
        return Err(ApiError::new(
            409,
            "TARGET_EXISTS",
            format!("目标目录已存在：{}", display_path(&target)),
        ));
    }
    target = canonicalize_target(&target)?;
    if target_exists(&target).map_err(|error| {
        ApiError::new(400, "INVALID_TARGET", format!("无法检查目标目录：{error}"))
    })? {
        return Err(ApiError::new(
            409,
            "TARGET_EXISTS",
            format!("目标目录已存在：{}", display_path(&target)),
        ));
    }
    let before = worktrees(project, &root).await?;
    if let Some(trees) = before["worktrees"].as_array() {
        let target_text = display_path(&target);
        if trees.iter().any(|tree| {
            tree["path"]
                .as_str()
                .is_some_and(|path| path_inside(path, &target_text))
        }) {
            return Err(ApiError::new(
                400,
                "INVALID_TARGET",
                "Worktree 目录不能位于现有工作区内部",
            ));
        }
        if let Some(checked_out) = trees
            .iter()
            .find(|tree| tree["branch"].as_str() == Some(branch) && tree["bare"] != json!(true))
        {
            return Err(ApiError::new(
                409,
                "BRANCH_CHECKED_OUT",
                format!(
                    "分支已在工作区中检出：{}",
                    checked_out["path"].as_str().unwrap_or("")
                ),
            ));
        }
    }
    let branch_exists = run(
        &root,
        &strings(&[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ]),
        None,
    )
    .await
    .is_ok_and(|result| result.code == 0);
    let mut args = vec!["worktree".to_string(), "add".to_string()];
    if branch_exists {
        args.push(display_path(&target));
        args.push(branch.to_string());
    } else {
        args.push("-b".into());
        args.push(branch.to_string());
        args.push(display_path(&target));
        args.push(if base.is_empty() {
            "HEAD".into()
        } else {
            base.to_string()
        });
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            ApiError::new(400, "INVALID_TARGET", format!("无法创建父目录：{error}"))
        })?;
    }
    let program = std::env::var("AGENTSPLIT_GIT").unwrap_or_else(|_| "git".into());
    match process::capture(&program, &args, &root, None, 120).await {
        Ok(result) if result.code == 0 => {}
        Ok(result) => {
            let detail = command_failure(&result.stderr, &result.stdout);
            let lower = detail.to_lowercase();
            if lower.contains("already checked out") || lower.contains("is already used") {
                return Err(ApiError::new(
                    409,
                    "BRANCH_CHECKED_OUT",
                    format!("Worktree 创建失败：{detail}"),
                ));
            }
            if lower.contains("already exists") || lower.contains("not an empty directory") {
                return Err(ApiError::new(
                    409,
                    "TARGET_EXISTS",
                    format!("Worktree 创建失败：{detail}"),
                ));
            }
            return Err(ApiError::new(
                400,
                "GIT_FAILED",
                format!("创建 Worktree 失败：{detail}"),
            ));
        }
        Err(error) => {
            return Err(ApiError::new(
                400,
                "GIT_FAILED",
                format!("创建 Worktree 失败：{}", error.body.error),
            ));
        }
    }
    let after = worktrees(project, &root).await?;
    let target_key = path_key(&display_path(&target));
    let worktree = after["worktrees"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|tree| {
            tree["path"]
                .as_str()
                .is_some_and(|path| path_key(path) == target_key)
        })
        .cloned()
        .unwrap_or(Value::Null);
    Ok(json!({
        "projectPath": display_path(&target),
        "gitRoot": display_path(&root),
        "branch": branch,
        "createdBranch": !branch_exists,
        "worktree": worktree,
        "worktrees": after["worktrees"],
    }))
}
async fn push_remote(root: &Path, branch: &str) -> ApiResult<String> {
    for key in [
        format!("branch.{branch}.pushRemote"),
        "remote.pushDefault".to_owned(),
        format!("branch.{branch}.remote"),
    ] {
        let result = run(root, &strings(&["config", "--get", &key]), None).await?;
        if result.code == 0 && !result.stdout.trim().is_empty() {
            return Ok(result.stdout.trim().to_owned());
        }
    }
    let output = git(root, &["remote"]).await?;
    let names: Vec<_> = output
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if names.contains(&"origin") {
        return Ok("origin".into());
    }
    match names.as_slice() {
        [] => Err(ApiError::new(409, "NO_REMOTE", "未配置 Git 远程仓库")),
        [only] => Ok((*only).to_owned()),
        _ => Err(ApiError::new(
            409,
            "AMBIGUOUS_PUSH_REMOTE",
            format!(
                "当前分支未配置上游，且仓库存在多个远程（{}）；请先设置上游或 pushRemote",
                names.join("、")
            ),
        )),
    }
}

async fn worktrees(project: &Path, root: &Path) -> ApiResult<Value> {
    let raw = git(root, &["worktree", "list", "--porcelain", "-z"]).await?;
    let canonical_project = project.canonicalize().ok();
    let project_path = display_path(project);
    let mut trees = Vec::new();
    let mut tree = json!({});
    for field in raw.split('\0') {
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        if key == "worktree" {
            if tree["path"].is_string() {
                trees.push(tree);
            }
            let worktree_path = PathBuf::from(value);
            let is_current = path_inside(value, &project_path)
                || canonical_project.as_ref().is_some_and(|project| {
                    worktree_path
                        .canonicalize()
                        .is_ok_and(|tree| project.starts_with(tree))
                });
            tree = json!({"path":value,"head":null,"branch":null,"detached":false,"bare":false,"locked":false,"prunable":false,"exists":Path::new(value).exists(),"isMain":trees.is_empty(),"isCurrent":is_current});
        } else {
            match key {
                "HEAD" => {
                    tree["head"] = json!(value);
                    tree["headShort"] = json!(value.chars().take(7).collect::<String>());
                }
                "branch" => {
                    tree["branch"] = json!(value.strip_prefix("refs/heads/").unwrap_or(value))
                }
                "detached" | "bare" | "locked" | "prunable" => tree[key] = json!(true),
                _ => {}
            }
        }
    }
    if tree["path"].is_string() {
        trees.push(tree);
    }
    Ok(
        json!({"projectPath":display_path(project),"gitRoot":display_path(root),"isGit":true,"worktrees":trees}),
    )
}

// Legacy Git and worktree handlers resolve a supplied path relative to the
// process, and use the configured project only when no path was supplied.
pub(crate) async fn project_directory(raw: &str, cwd: &Path, missing: &str) -> ApiResult<PathBuf> {
    let target = if raw.is_empty() {
        cwd.to_path_buf()
    } else {
        crate::session_usage::resolve_path(Path::new(raw))
    };
    match tokio::fs::metadata(&target).await {
        Ok(meta) if meta.is_dir() => Ok(target),
        Ok(_) => Err(ApiError::bad_request(format!(
            "不是目录：{}",
            display_path(&target)
        ))),
        Err(_) => Err(ApiError::bad_request(format!(
            "{missing}：{}",
            display_path(&target)
        ))),
    }
}

pub(crate) async fn handle(
    state: &AppState,
    method: &Method,
    route: &str,
    query: &Query,
    body: &Value,
) -> ApiResult<Value> {
    let action = route.trim_start_matches("/api/git/");
    let read_actions = [
        "changes",
        "branches",
        "diff",
        "commits",
        "commit",
        "stashes",
        "stash/diff",
        "worktrees",
    ];
    let write_actions = [
        "branch",
        "switch",
        "branch/delete",
        "stage",
        "unstage",
        "stage-all",
        "discard",
        "commit",
        "amend",
        "push",
        "fetch",
        "pull",
        "merge",
        "stash",
        "hunk",
        "worktrees",
        "worktrees/prune",
    ];
    let read = method == Method::GET;
    if !read_actions.contains(&action) && !write_actions.contains(&action) {
        return Err(ApiError::not_found());
    }
    if !(read && read_actions.contains(&action)
        || method == Method::POST && write_actions.contains(&action)
        || method == Method::DELETE && action == "worktrees")
    {
        return Err(ApiError::new(405, "METHOD_NOT_ALLOWED", "不支持的请求方法"));
    }
    let q = |key: &str| query.get(key).map(String::as_str).unwrap_or("");
    let b = |key: &str| text(body, key).map(|s| s.unwrap_or(""));
    let raw_path = if read {
        q("path")
    } else {
        text(body, "path")?.unwrap_or(q("path"))
    };
    let project = project_directory(raw_path, &state.config.cwd, "工作目录不存在").await?;
    let root = match root(&project).await {
        Ok(root) => root,
        Err(error)
            if read && action == "changes" && error.body.code.as_deref() == Some("NOT_GIT") =>
        {
            return Ok(
                json!({"projectPath":display_path(&project),"gitRoot":null,"isGit":false,"changes":[],"counts":{"total":0,"staged":0,"unstaged":0,"untracked":0},"truncated":false}),
            );
        }
        Err(error) => return Err(error),
    };
    let lock = {
        state
            .repository_locks
            .lock()
            .unwrap()
            .entry(root.clone())
            .or_default()
            .clone()
    };
    let _guard = if read { None } else { Some(lock.lock().await) };
    if read {
        return match action {
            "changes" => changes(&project, &root).await,
            "branches" => branches(&project, &root).await,
            "diff" => diff(&root, q("file"), matches!(q("staged"), "1" | "true")).await,
            "worktrees" => worktrees(&project, &root).await,
            "stashes" => Ok(
                json!({"projectPath":display_path(&project),"gitRoot":display_path(&root),"isGit":true,"stashes":stashes(&root).await?}),
            ),
            "commits" | "commit" => history(&project, &root, action, query).await,
            "stash/diff" => {
                let stash = stash_ref(&root, q("index"), q("expectedHash"), false).await?;
                let raw = git(
                    &root,
                    &[
                        "stash",
                        "show",
                        "--patch",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                        &stash,
                    ],
                )
                .await?;
                let (value, truncated) = cut(&raw, 512 * 1024);
                Ok(json!({"gitRoot":display_path(&root),"diff":value,"truncated":truncated}))
            }
            _ => Err(ApiError::not_found()),
        };
    }
    let mut args = Vec::new();
    match action {
        "branch" => {
            let name = branch(&root, b("name")?).await?;
            args = strings(&["switch", "-c", &name]);
        }
        "switch" => {
            let name = branch(&root, b("name")?).await?;
            args = strings(&["switch", &name]);
        }
        "branch/delete" => {
            let name = branch(&root, b("name")?).await?;
            args = strings(&[
                "branch",
                if body["force"] == true { "-D" } else { "-d" },
                &name,
            ]);
        }
        "stage" | "unstage" | "discard" => {
            let file = file(&root, b("file")?)?;
            if action == "stage" {
                args = strings(&["add", "--", &file]);
            } else if action == "unstage" {
                args = if run(&root, &strings(&["rev-parse", "--verify", "HEAD"]), None)
                    .await?
                    .code
                    == 0
                {
                    strings(&["reset", "HEAD", "--", &file])
                } else {
                    strings(&["rm", "--cached", "--", &file])
                };
            } else {
                if run(
                    &root,
                    &strings(&["ls-files", "--error-unmatch", "--", &file]),
                    None,
                )
                .await?
                .code
                    != 0
                {
                    return Err(ApiError::new(409, "UNTRACKED_FILE", "不能丢弃未跟踪文件"));
                }
                args = strings(&["restore", "--worktree", "--", &file]);
            }
        }
        "stage-all" => args = strings(&["add", "--all"]),
        "commit" | "amend" => {
            let message = b("message")?.trim();
            if message.chars().count() > 5000
                || message.contains('\0')
                || (message.is_empty() && action == "commit")
            {
                return Err(ApiError::new(
                    400,
                    "INVALID_MESSAGE",
                    "提交信息不能为空且最多 5000 个字符",
                ));
            }
            args.push("commit".into());
            if action == "amend" {
                args.push("--amend".into());
            }
            if message.is_empty() {
                args.push("--no-edit".into());
            } else {
                args.extend(strings(&["-m", message]));
            }
        }
        "push" => {
            let branch = git(&root, &["branch", "--show-current"])
                .await?
                .trim()
                .to_string();
            if branch.is_empty() {
                return Err(ApiError::new(409, "DETACHED_HEAD", "游离 HEAD 不能推送"));
            }
            if run(
                &root,
                &strings(&[
                    "rev-parse",
                    "--abbrev-ref",
                    "--symbolic-full-name",
                    "@{upstream}",
                ]),
                None,
            )
            .await?
            .code
                == 0
            {
                args = strings(&["push"]);
            } else {
                let remote = push_remote(&root, &branch).await?;
                args = strings(&[
                    "push",
                    "--set-upstream",
                    &argument(&remote, "remote")?,
                    &branch,
                ]);
            }
        }
        "fetch" => {
            args = strings(&["fetch"]);
            if body["prune"] != false {
                args.push("--prune".into());
            }
            if !b("remote")?.is_empty() {
                args.push(argument(b("remote")?, "remote")?);
            }
        }
        "pull" => {
            args = strings(&["pull"]);
            if body["rebase"] == true {
                args.push("--rebase".into());
            } else if body["ffOnly"] != false {
                args.push("--ff-only".into());
            }
        }
        "merge" => {
            let source = argument(b("source")?, "source")?;
            let head = git(&root, &["rev-parse", "HEAD"]).await?.trim().to_string();
            if !b("expectedHead")?.is_empty() && head != b("expectedHead")? {
                return Err(ApiError::new(
                    409,
                    "HEAD_CHANGED",
                    "HEAD 已变化，请刷新后重试",
                ));
            }
            if changes(&project, &root).await?["counts"]["total"] != 0 {
                return Err(ApiError::new(
                    409,
                    "DIRTY_WORKTREE",
                    "合并前请提交或暂存本地变更",
                ));
            }
            args = strings(&["merge", "--no-edit"]);
            if body["noFf"] == true {
                args.push("--no-ff".into());
            }
            if !b("message")?.is_empty() {
                args.extend(strings(&["-m", b("message")?]));
            }
            args.extend(strings(&["--", &source]));
            let result = run(&root, &args, None).await?;
            if result.code != 0 {
                let conflicts =
                    git(&root, &["diff", "--name-only", "--diff-filter=U", "-z"]).await?;
                let aborted = if body["abortOnConflict"] != false {
                    run(&root, &strings(&["merge", "--abort"]), None)
                        .await?
                        .code
                        == 0
                } else {
                    false
                };
                let mut error = ApiError::new(409, "MERGE_CONFLICT", "合并失败");
                error.body.details = Some(
                    json!({"conflicts":conflicts.split('\0').filter(|s|!s.is_empty()).collect::<Vec<_>>(),"aborted":aborted}),
                );
                return Err(error);
            }
            return Ok(
                json!({"ok":true,"head":git(&root,&["rev-parse","HEAD"]).await?.trim(),"output":result.stdout,"changes":changes(&project,&root).await?}),
            );
        }
        "stash" => {
            let action = if b("action")?.is_empty() {
                "push"
            } else {
                b("action")?
            };
            if action == "push" {
                args = strings(&["stash", "push"]);
                if body["includeUntracked"] != false {
                    args.push("--include-untracked".into());
                }
                if body["keepIndex"] == true {
                    args.push("--keep-index".into());
                }
                let message = b("message")?;
                if message.chars().count() > 200 {
                    return Err(ApiError::invalid("Stash 说明最多 200 个字符"));
                }
                args.extend(strings(&[
                    "-m",
                    if message.is_empty() {
                        "AgentSplit stash"
                    } else {
                        message
                    },
                ]));
            } else {
                if !["apply", "pop", "drop"].contains(&action) {
                    return Err(ApiError::invalid("Invalid stash action"));
                }
                let index = body["index"]
                    .as_u64()
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| body["index"].as_str().unwrap_or("0").into());
                let reference = stash_ref(&root, &index, b("expectedHash")?, true).await?;
                if action == "apply" {
                    args = strings(&["stash", "apply", b("expectedHash")?]);
                } else {
                    let index = reference
                        .strip_prefix("stash@{")
                        .and_then(|s| s.strip_suffix('}'))
                        .and_then(|s| s.parse().ok())
                        .ok_or_else(|| ApiError::invalid("Invalid stash index"))?;
                    let output =
                        stash::remove(&root, index, b("expectedHash")?, action == "pop").await?;
                    return Ok(
                        json!({"ok":true,"action":action,"index":index,"output":cut(&output,2000).0,"changes":changes(&project,&root).await?,"stashes":stashes(&root).await?}),
                    );
                }
            }
        }
        "hunk" => return hunk(&project, &root, body).await,
        "worktrees/prune" => {
            let dry_run = body["dryRun"] == true || q("dryRun") == "1";
            let mut args = strings(&["worktree", "prune", "--verbose", "--expire", "now"]);
            if dry_run {
                args.push("--dry-run".into());
            }
            let result = run(&root, &args, None).await?;
            if result.code != 0 {
                let detail = command_failure(&result.stderr, &result.stdout);
                return Err(ApiError::new(
                    400,
                    "GIT_FAILED",
                    format!("清理 Worktree 记录失败：{detail}"),
                ));
            }
            let text = format!("{}\n{}", result.stderr, result.stdout);
            let candidates: Vec<Value> = text
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .take(100)
                .map(|line| {
                    let lower = line.to_ascii_lowercase();
                    let rest = if lower.starts_with("would remove ") {
                        Some(&line["would remove ".len()..])
                    } else if lower.starts_with("removing ") {
                        Some(&line["removing ".len()..])
                    } else {
                        None
                    };
                    match rest {
                        Some(rest) => {
                            let (path_part, reason) = rest
                                .split_once(": ")
                                .map_or((rest, ""), |(path, reason)| (path, reason));
                            json!({"name":path_part,"path":path_part,"reason":reason})
                        }
                        None => json!({"name":"","path":"","reason":line}),
                    }
                })
                .collect();
            let after = if dry_run {
                None
            } else {
                Some(worktrees(&project, &root).await?)
            };
            let pruned = if dry_run {
                Vec::new()
            } else {
                candidates.clone()
            };
            return Ok(json!({
                "ok": true,
                "output": cut(&text, 2000).0,
                "changes": changes(&project, &root).await?,
                "projectPath": display_path(&project),
                "gitRoot": display_path(&root),
                "dryRun": dry_run,
                "candidates": candidates,
                "pruned": pruned,
                "count": candidates.len(),
                "worktrees": after
                    .as_ref()
                    .map_or(Value::Null, |value| value["worktrees"].clone()),
            }));
        }
        "worktrees" if method == Method::DELETE => {
            let raw = text(body, "worktreePath")?.unwrap_or(q("worktreePath"));
            let expanded = expand_target_path(raw);
            if expanded.is_empty() {
                return Err(ApiError::invalid("缺少工作区路径"));
            }
            let target = normalize_absolute(&root.join(expanded));
            let target_key = path_key(&display_path(&target));
            let trees = worktrees(&project, &root).await?;
            let tree = trees["worktrees"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| {
                    t["path"]
                        .as_str()
                        .is_some_and(|path| path_key(path) == target_key)
                })
                .ok_or_else(ApiError::not_found)?;
            if tree["isMain"] == true || tree["isCurrent"] == true {
                return Err(ApiError::new(
                    409,
                    "WORKTREE_IN_USE",
                    "不能移除主工作区或当前工作区",
                ));
            }
            args = strings(&["worktree", "remove"]);
            if body["force"] == true {
                args.push("--force".into());
            }
            args.push(tree["path"].as_str().unwrap().to_owned());
        }
        "worktrees" => {
            let target_path = b("targetPath")?;
            let target_path = (!target_path.is_empty()).then_some(target_path);
            let created =
                create_worktree_at(&project, b("branch")?, b("base")?, target_path).await?;
            return Ok(json!({
                "ok": true,
                "output": "",
                "changes": changes(&project, &root).await?,
                "projectPath": created["projectPath"],
                "gitRoot": created["gitRoot"],
                "branch": created["branch"],
                "createdBranch": created["createdBranch"],
                "worktree": created["worktree"],
                "worktrees": created["worktrees"],
            }));
        }
        _ => return Err(ApiError::not_found()),
    }
    let output = checked(&root, &args, None).await?;
    let mut response =
        json!({"ok":true,"output":cut(&output,2000).0,"changes":changes(&project,&root).await?});
    if ["commit", "amend"].contains(&action) {
        response["hash"] = json!(git(&root, &["rev-parse", "HEAD"]).await?.trim());
    }
    if ["branch", "switch", "branch/delete"].contains(&action) {
        response["branches"] = branches(&project, &root).await?;
    }
    if action == "stash" {
        response["stashes"] = stashes(&root).await?;
        if output.contains("No local changes") {
            return Err(ApiError::new(
                409,
                "NOTHING_TO_STASH",
                "没有可 Stash 的本地变更",
            ));
        }
    }
    if action.starts_with("worktrees") {
        response["worktrees"] = worktrees(&project, &root).await?["worktrees"].clone();
    }
    Ok(response)
}
async fn stash_ref(root: &Path, index: &str, expected: &str, required: bool) -> ApiResult<String> {
    let index = if index.is_empty() { "0" } else { index };
    let index = index
        .strip_prefix("stash@{")
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(index)
        .parse::<u16>()
        .ok()
        .filter(|i| *i < 1000)
        .ok_or_else(|| ApiError::invalid("Invalid stash index"))?;
    let reference = format!("stash@{{{index}}}");
    let hash = git(root, &["rev-parse", "--verify", &reference]).await?;
    if (required && expected.is_empty()) || (!expected.is_empty() && hash.trim() != expected) {
        return Err(ApiError::new(
            409,
            "STASH_CHANGED",
            "Stash 列表已更新，请刷新后重新选择",
        ));
    }
    Ok(reference)
}
async fn history(project: &Path, root: &Path, action: &str, query: &Query) -> ApiResult<Value> {
    let q = |k: &str| query.get(k).map(String::as_str).unwrap_or("");
    let limit = q("limit").parse::<usize>().unwrap_or(20).clamp(1, 100);
    let offset = q("offset").parse::<usize>().unwrap_or(0).min(1_000_000);
    let detail = action == "commit";
    let format = if detail {
        "--format=%H%x00%h%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%D%x00%s%x00%b%x1e"
    } else {
        "--format=%H%x00%h%x00%an%x00%aI%x00%D%x00%s%x1e"
    };
    let mut args = if detail {
        strings(&["show", "-s", format])
    } else {
        strings(&[
            "log",
            format,
            &format!("-n{}", limit + 1),
            &format!("--skip={offset}"),
        ])
    };
    if detail {
        let hash = q("hash");
        if !(4..=64).contains(&hash.len()) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ApiError::new(400, "INVALID_COMMIT", "提交哈希不合法"));
        }
        args.push(hash.into());
    } else {
        for (key, flag) in [
            ("search", "--grep"),
            ("author", "--author"),
            ("since", "--since"),
            ("until", "--until"),
        ] {
            if !q(key).is_empty() {
                argument(q(key), key)?;
                args.push(format!("{flag}={}", q(key)));
            }
        }
        if !q("search").is_empty() {
            args.extend(strings(&["--fixed-strings", "--regexp-ignore-case"]));
        }
        if !q("branch").is_empty() {
            args.push(branch(root, q("branch")).await?);
        }
        if !q("file").is_empty() {
            args.extend(strings(&["--", &file(root, q("file"))?]));
        }
    }
    let raw = run(root, &args, None).await?;
    if raw.code != 0
        && (detail
            || run(root, &strings(&["rev-parse", "--verify", "HEAD"]), None)
                .await?
                .code
                == 0)
    {
        return Err(ApiError::new(
            if detail { 404 } else { 502 },
            if detail {
                "COMMIT_NOT_FOUND"
            } else {
                "GIT_LOG_FAILED"
            },
            raw.stderr,
        ));
    }
    let mut commits = Vec::new();
    for record in raw.stdout.split('\u{1e}') {
        let p: Vec<_> = record.trim().split('\0').collect();
        if p.len() < 6 {
            continue;
        }
        let keys = if detail {
            vec![
                "hash",
                "shortHash",
                "author",
                "authorEmail",
                "date",
                "committer",
                "committerEmail",
                "committedAt",
                "refs",
                "subject",
                "body",
            ]
        } else {
            vec!["hash", "shortHash", "author", "date", "refs", "subject"]
        };
        let mut commit = json!({});
        for (key, val) in keys.iter().zip(p.iter()) {
            commit[*key] = if *key == "refs" {
                json!(
                    val.split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                )
            } else {
                json!(val)
            };
        }
        commits.push(commit);
    }
    if detail {
        let commit = commits.first().ok_or_else(ApiError::not_found)?;
        let hash = commit["hash"].as_str().unwrap();
        let raw = git(
            root,
            &[
                "show",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--format=",
                "--patch",
                hash,
            ],
        )
        .await?;
        let (diff, truncated) = cut(&raw, 512 * 1024);
        let stats = git(root, &["show", "--numstat", "--format=", hash]).await?;
        let files:Vec<_>=stats.lines().filter_map(|line|{let p:Vec<_>=line.splitn(3,'\t').collect();if p.len()!=3{return None;}Some(json!({"path":p[2],"additions":p[0].parse::<u64>().ok(),"deletions":p[1].parse::<u64>().ok(),"binary":p[0]=="-"}))}).take(200).collect();
        return Ok(
            json!({"projectPath":display_path(project),"gitRoot":display_path(root),"commit":commit,"files":files,"diff":diff,"truncated":truncated,"diffError":null}),
        );
    }
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    Ok(
        json!({"projectPath":display_path(project),"gitRoot":display_path(root),"isGit":true,"file":q("file"),"offset":offset,"limit":limit,"hasMore":has_more,"nextOffset":offset+commits.len(),"commits":commits,"filters":{"search":q("search"),"author":q("author"),"since":q("since"),"until":q("until"),"branch":q("branch")}}),
    )
}
async fn hunk(project: &Path, root: &Path, body: &Value) -> ApiResult<Value> {
    let relative = text(body, "file")?.unwrap_or("");
    let current = diff(root, relative, body["reverse"] == true).await?;
    if current["binary"] == true || current["truncated"] == true || current["untracked"] == true {
        return Err(ApiError::invalid("此文件不能逐块暂存"));
    }
    let expected = text(body, "expectedDiffHash")?.unwrap_or("");
    if expected.is_empty() || current["diffHash"] != expected {
        return Err(ApiError::new(
            409,
            "DIFF_CHANGED",
            "Diff 已变化，请刷新后重试",
        ));
    }
    let raw = current["diff"].as_str().unwrap_or("");
    let lines: Vec<_> = raw.split_inclusive('\n').collect();
    let starts: Vec<_> = lines
        .iter()
        .enumerate()
        .filter_map(|(i, l)| l.starts_with("@@ ").then_some(i))
        .collect();
    let index = body["hunkIndex"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .filter(|i| *i < starts.len())
        .ok_or_else(|| ApiError::invalid("Invalid hunk index"))?;
    let patch = format!(
        "{}{}",
        lines[..starts[0]].concat(),
        lines[starts[index]..starts.get(index + 1).copied().unwrap_or(lines.len())].concat()
    );
    let mut args = strings(&["apply", "--cached", "--unidiff-zero"]);
    if body["reverse"] == true {
        args.push("--reverse".into());
    }
    args.push("-".into());
    checked(root, &args, Some(&patch)).await?;
    Ok(json!({"ok":true,"changes":changes(project,root).await?}))
}
