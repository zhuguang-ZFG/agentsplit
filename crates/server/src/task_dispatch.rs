//! Pure task dispatch planning helpers ported from the legacy UI modules.
use crate::task_execution::{
    is_path_inside_project, js_strict_eq, js_string, js_truthy, same_path,
};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, sync::LazyLock};

static KIND_TEST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)测试|回归|\b(?:test|spec)\b").expect("task kind pattern"));
static KIND_DOCS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)文档|说明|\b(?:docs?|readme)\b").expect("task kind pattern"));
static KIND_REVIEW: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)审阅|评审|审查|\breview\b").expect("task kind pattern"));
static KIND_FIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)修复|修正|\b(?:fix|bug)\b").expect("task kind pattern"));

pub fn is_available_agent(pane: &Value) -> bool {
    let program_idle = pane
        .get("programStatus")
        .and_then(|status| status.get("state"))
        .and_then(Value::as_str)
        .is_some_and(|state| matches!(state, "idle" | "done"));
    let remote = pane.get("remote").is_some_and(js_truthy);
    let agent = pane.get("agent");
    let agent_source = agent
        .and_then(|value| value.get("source"))
        .and_then(Value::as_str);
    let remote_trusted = !remote || (agent_source == Some("program-status") && program_idle);
    let agent_id_truthy = agent
        .and_then(|value| value.get("id"))
        .is_some_and(js_truthy);
    let source_ok = matches!(agent_source, Some("process" | "extension"))
        || (agent_source == Some("program-status") && program_idle);
    pane.get("running").is_some_and(js_truthy)
        && remote_trusted
        && !pane.get("inputLocked").is_some_and(js_truthy)
        && !pane.get("delegatePending").is_some_and(js_truthy)
        && agent_id_truthy
        && pane.get("status").and_then(Value::as_str) == Some("idle")
        && source_ok
}

fn nullable(value: Option<&Value>) -> Value {
    match value {
        None | Some(Value::Null) => Value::Null,
        Some(value) => value.clone(),
    }
}

pub fn comparison_target(pane: &Value) -> Value {
    let agent = pane.get("agent");
    let pid = agent
        .and_then(|value| value.get("process"))
        .and_then(|process| process.get("pid"));
    let session = pane.get("agentSession");
    let mut target = Map::new();
    target.insert("id".into(), nullable(pane.get("id")));
    target.insert("createdAt".into(), nullable(pane.get("createdAt")));
    target.insert("restarts".into(), nullable(pane.get("restarts")));
    target.insert(
        "agentId".into(),
        nullable(agent.and_then(|value| value.get("id"))),
    );
    target.insert(
        "source".into(),
        nullable(agent.and_then(|value| value.get("source"))),
    );
    target.insert("pid".into(), nullable(pid));
    target.insert(
        "sessionId".into(),
        nullable(session.and_then(|value| value.get("id"))),
    );
    target.insert(
        "sessionPath".into(),
        nullable(session.and_then(|value| value.get("path"))),
    );
    target.insert("cwd".into(), nullable(pane.get("cwd")));
    target.insert("projectPath".into(), nullable(pane.get("projectPath")));
    Value::Object(target)
}

pub fn matches_target(pane: &Value, target: &Value) -> bool {
    if !pane.get("agent").is_some_and(js_truthy) || !js_truthy(target) {
        return false;
    }
    let Some(actual) = comparison_target(pane).as_object().cloned() else {
        return false;
    };
    for (key, value) in &actual {
        let expected = target.get(key);
        if matches!(key.as_str(), "sessionId" | "sessionPath") && !expected.is_some_and(js_truthy) {
            continue;
        }
        if !js_strict_eq(Some(value), expected) {
            return false;
        }
    }
    true
}

fn timestamp(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn fresh_age(updated_at: Option<&Value>, now_ms: u64) -> Option<f64> {
    let updated = timestamp(updated_at)?;
    let age = now_ms as f64 - updated;
    (0.0..120_000.0).contains(&age).then_some(age)
}

pub fn agent_hints(pane: &Value, now_ms: u64) -> Map<String, Value> {
    let mut hints = Map::new();
    if !pane.get("running").is_some_and(js_truthy) {
        return hints;
    }
    let remote = pane.get("remote").is_some_and(js_truthy);
    for key in ["quota", "file"] {
        let Some(hint) = pane.get("screenHints").and_then(|hints| hints.get(key)) else {
            continue;
        };
        if remote || fresh_age(hint.get("updatedAt"), now_ms).is_none() {
            continue;
        }
        if let Some(value) = hint.get("value") {
            hints.insert(key.into(), value.clone());
        }
    }
    let status = pane.get("programStatus");
    if fresh_age(status.and_then(|value| value.get("updatedAt")), now_ms).is_some()
        && let Some(values) = status
            .and_then(|value| value.get("hints"))
            .and_then(Value::as_object)
    {
        for (key, value) in values {
            hints.insert(key.clone(), value.clone());
        }
    }
    hints
}

pub fn workspaces_overlap(left: &str, right: &str) -> bool {
    !left.is_empty()
        && !right.is_empty()
        && (is_path_inside_project(left, right) || is_path_inside_project(right, left))
}

fn task_kind(task: &Value) -> &'static str {
    let title = task.get("title").and_then(Value::as_str).unwrap_or("");
    if KIND_TEST.is_match(title) {
        "test"
    } else if KIND_DOCS.is_match(title) {
        "docs"
    } else if KIND_REVIEW.is_match(title) {
        "review"
    } else if KIND_FIX.is_match(title) {
        "fix"
    } else {
        "general"
    }
}

fn review_scores(task: &Value, tasks: &[Value]) -> HashMap<String, (u64, u64)> {
    let kind = task_kind(task);
    let project = task
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut stats: HashMap<String, (u64, u64)> = HashMap::new();
    for past in tasks {
        let agent_id = past.get("agentId").and_then(Value::as_str).unwrap_or("");
        let past_project = past
            .get("projectPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let reviews = past
            .get("reviews")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if past.get("status").and_then(Value::as_str) != Some("done")
            || agent_id.is_empty()
            || reviews.is_empty()
            || past_project.is_empty()
            || !same_path(project, past_project)
            || task_kind(past) != kind
        {
            continue;
        }
        let key = agent_id.to_lowercase();
        let entry = stats.entry(key).or_insert((0, 0));
        entry.0 += 1;
        let first = &reviews[0];
        let passed = first.get("verdict").and_then(Value::as_str) == Some("approved")
            && first
                .get("findings")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty);
        if passed {
            entry.1 += 1;
        }
    }
    stats
}

fn linked_worktree<'a>(task: &Value, git: &'a Value) -> Option<&'a Value> {
    let branch = task.get("branch").and_then(Value::as_str).unwrap_or("");
    let worktree_path = task
        .get("worktreePath")
        .and_then(Value::as_str)
        .unwrap_or("");
    git.get("worktrees")
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find(|worktree| {
                worktree.get("isMain") != Some(&json!(true))
                    && worktree.get("exists") == Some(&json!(true))
                    && worktree.get("prunable") != Some(&json!(true))
                    && worktree.get("branch").and_then(Value::as_str) == Some(branch)
                    && worktree
                        .get("path")
                        .and_then(Value::as_str)
                        .is_some_and(|path| same_path(path, worktree_path))
            })
        })
}

fn blocked(reason: impl Into<String>) -> Value {
    json!({"reason": reason.into()})
}

fn blocked_action(reason: impl Into<String>, action: &str) -> Value {
    json!({"reason": reason.into(), "action": action})
}

pub fn recommend_in_workspace(
    task: &Value,
    tasks: &[Value],
    panes: &[Value],
    git: &Value,
    root: &str,
) -> Value {
    let worktree_path = task
        .get("worktreePath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let project_path = task
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");
    let path = if worktree_path.is_empty() {
        project_path
    } else {
        worktree_path
    };
    let git_root = git.get("gitRoot").and_then(Value::as_str).unwrap_or("");
    let is_git = git.get("isGit").is_some_and(js_truthy);
    let worktrees = git
        .get("worktrees")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let branch = task.get("branch").and_then(Value::as_str).unwrap_or("");
    if !worktree_path.is_empty() {
        let Some(linked) = linked_worktree(task, git) else {
            return blocked("独立工作区已锁定、失效或分支已变更，请先检查 Git Worktree。");
        };
        if linked.get("locked").is_some_and(js_truthy) {
            return blocked("独立工作区已锁定、失效或分支已变更，请先检查 Git Worktree。");
        }
    } else if worktrees.iter().any(|worktree| {
        worktree.get("locked").is_some_and(js_truthy)
            && worktree
                .get("path")
                .and_then(Value::as_str)
                .is_some_and(|path| same_path(path, git_root))
    }) {
        return blocked("当前工作区已锁定，请先检查 Git Worktree。");
    } else if !branch.is_empty() {
        if !is_git {
            return blocked("当前目录不是 Git 仓库，无法核对任务分支。");
        }
        let Some(checkout) = worktrees
            .iter()
            .find(|worktree| worktree.get("branch").and_then(Value::as_str) == Some(branch))
        else {
            return blocked_action("任务分支尚未检出，建议为它分配独立 Worktree。", "allocate");
        };
        if checkout.get("exists") != Some(&json!(true))
            || checkout.get("prunable") == Some(&json!(true))
            || checkout.get("locked").is_some_and(js_truthy)
            || checkout.get("bare").is_some_and(js_truthy)
        {
            return blocked("分支所在工作区不可用，请先检查 Git Worktree。");
        }
        let checkout_path = checkout.get("path").and_then(Value::as_str).unwrap_or("");
        if !same_path(checkout_path, git_root) {
            return blocked(format!(
                "任务分支已在 {checkout_path} 检出。请核对后将任务工程改为该目录。"
            ));
        }
    }

    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("");
    let mut reserved: HashMap<String, String> = HashMap::new();
    for other in tasks {
        let other_id = other.get("id").and_then(Value::as_str).unwrap_or("");
        let status = other.get("status").and_then(Value::as_str).unwrap_or("");
        if other_id == task_id
            || !matches!(status, "in_progress" | "blocked")
            || other.get("workspaceReleased") == Some(&json!(true))
        {
            continue;
        }
        let other_worktree = other
            .get("worktreePath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let occupied = if other_worktree.is_empty() {
            other
                .get("projectPath")
                .and_then(Value::as_str)
                .unwrap_or("")
        } else {
            other_worktree
        };
        if workspaces_overlap(occupied, root)
            || (path != root && !path.is_empty() && same_path(occupied, path))
        {
            if is_git && worktree_path.is_empty() {
                return blocked_action(
                    "工作区与进行中或受阻任务重叠，建议用不同分支分配独立 Worktree。",
                    "allocate",
                );
            }
            return blocked("工作区与进行中或受阻任务重叠，请先确认工作区已释放。");
        }
        let pane_id = other
            .get("paneId")
            .filter(|value| js_truthy(value))
            .and_then(Value::as_str);
        if let Some(pane_id) = pane_id {
            let created =
                js_string(other.get("paneCreatedAt")).unwrap_or_else(|| "undefined".into());
            reserved.insert(pane_id.to_string(), created);
        }
    }

    let task_agent = task
        .get("agentId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    let task_session = task.get("sessionId").and_then(Value::as_str).unwrap_or("");
    let session_truthy = task.get("sessionId").is_some_and(js_truthy);
    let stats = review_scores(task, tasks);
    let mut best: Option<(&Value, f64, f64)> = None;
    let mut rank = -1.0;
    let mut limited = false;
    for pane in panes {
        if !is_available_agent(pane) {
            continue;
        }
        let pane_cwd = pane.get("cwd").and_then(Value::as_str).unwrap_or("");
        if !same_path(pane_cwd, path) {
            continue;
        }
        let pane_id = pane.get("id").and_then(Value::as_str).unwrap_or("");
        let pane_created = js_string(pane.get("createdAt")).unwrap_or_else(|| "undefined".into());
        if reserved
            .get(pane_id)
            .is_some_and(|expected| expected == &pane_created)
        {
            continue;
        }
        let linked = !task
            .get("paneId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .is_empty()
            && pane_id == task.get("paneId").and_then(Value::as_str).unwrap_or("");
        if linked {
            let task_created =
                js_string(task.get("paneCreatedAt")).unwrap_or_else(|| "undefined".into());
            if pane_created != task_created {
                continue;
            }
        }
        let agent = pane.get("agent");
        let pane_agent_id = agent
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase();
        let pane_agent_name = agent
            .and_then(|value| value.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase();
        let preferred = !task_agent.is_empty()
            && (pane_agent_id == task_agent
                || (!pane_agent_name.is_empty() && pane_agent_name == task_agent));
        if session_truthy {
            let pane_session = pane
                .get("agentSession")
                .and_then(|value| value.get("id"))
                .and_then(Value::as_str);
            if pane_session != Some(task_session) || (!task_agent.is_empty() && !preferred) {
                continue;
            }
        }
        let history = stats.get(&pane_agent_id);
        let quality = match history {
            Some((count, passed)) if *count >= 3 => (*passed as f64 + 1.0) / (*count as f64 + 2.0),
            _ => 0.5,
        };
        let hints = agent_hints(pane, current_millis());
        let quota = hints.get("quota").and_then(Value::as_f64);
        let context = hints.get("context").and_then(Value::as_f64);
        let pressure = if quota == Some(0.0) || context == Some(100.0) {
            0.95
        } else if quota.is_some_and(|value| value < 10.0)
            || context.is_some_and(|value| value >= 90.0)
        {
            0.35
        } else {
            0.0
        };
        if pressure > 0.0 {
            limited = true;
        }
        let score = if linked {
            2.0
        } else if preferred {
            1.0
        } else {
            quality * (1.0 - pressure)
        };
        let state_changed = timestamp(pane.get("stateChangedAt")).unwrap_or(f64::NAN);
        let replace = match best {
            None => score > rank,
            Some((_, best_score, best_changed)) => {
                score > best_score || (score == best_score && state_changed < best_changed)
            }
        };
        if replace {
            best = Some((pane, score, state_changed));
            rank = score;
        }
    }
    let Some((pane, _, _)) = best else {
        return blocked(if session_truthy {
            "此目录没有与任务会话匹配的空闲 Agent。请先恢复会话，或编辑任务更换关联。"
        } else {
            "此目录暂无可用 Agent。请启动本地 Agent，或等窗格空闲并解除输入锁定后刷新。"
        });
    };
    let reason = if session_truthy {
        "会话匹配"
    } else if rank == 2.0 {
        "原关联窗格"
    } else if rank == 1.0 {
        "任务指定的 Agent"
    } else if limited {
        "参考终端显示或上报的剩余额度、上下文与审阅记录"
    } else if stats.values().any(|(count, _)| *count >= 3) {
        "参考同类任务审阅记录和空闲时间"
    } else {
        "同目录空闲时间最长"
    };
    json!({"reason": reason, "pane": pane, "action": "assign"})
}

fn current_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pane(id: &str, cwd: &str) -> Value {
        json!({
            "id": id,
            "createdAt": 100,
            "restarts": 0,
            "cwd": cwd,
            "projectPath": cwd,
            "running": true,
            "status": "idle",
            "statusSource": "process",
            "inputLocked": false,
            "delegatePending": false,
            "remote": null,
            "screenHints": {},
            "programStatus": null,
            "agent": {
                "id": "claude",
                "name": "Claude",
                "source": "process",
                "process": {"pid": 42}
            },
            "agentSession": null,
            "stateChangedAt": 1
        })
    }

    fn git(root: &str, worktrees: Value) -> Value {
        json!({
            "projectPath": root,
            "gitRoot": root,
            "isGit": true,
            "worktrees": worktrees
        })
    }

    fn main_worktree(root: &str) -> Value {
        json!({"path": root, "branch": "main", "exists": true, "isMain": true, "locked": false, "prunable": false, "bare": false})
    }

    #[test]
    fn available_agent_and_target_matching_preserve_identity_rules() {
        let candidate = pane("p1", "/repo");
        assert!(is_available_agent(&candidate));
        let shell = json!({"running":true,"status":"idle","inputLocked":false,"agent":null});
        assert!(!is_available_agent(&shell));
        let mut locked = candidate.clone();
        locked["inputLocked"] = json!(true);
        assert!(!is_available_agent(&locked));
        let mut remote = candidate.clone();
        remote["remote"] = json!({"kind": "ssh"});
        assert!(!is_available_agent(&remote));
        remote["agent"]["source"] = json!("program-status");
        remote["programStatus"] = json!({"state": "idle"});
        assert!(is_available_agent(&remote));

        let target = comparison_target(&candidate);
        assert!(matches_target(&candidate, &target));
        assert!(!matches_target(&candidate, &json!({"id": "other"})));
        let target_without_session = json!({
            "id": "p1", "createdAt": 100, "restarts": 0, "agentId": "claude",
            "source": "process", "pid": 42, "sessionId": null, "sessionPath": null,
            "cwd": "/repo", "projectPath": "/repo"
        });
        let mut with_session = candidate.clone();
        with_session["agentSession"] = json!({"id": "s1", "path": "/s.jsonl"});
        assert!(matches_target(&with_session, &target_without_session));
    }

    #[test]
    fn recommendation_respects_branch_lock_overlap_and_pane_reservation() {
        let root = "/repo";
        let task = json!({"id":"t1","title":"work","status":"todo","projectPath":root,"branch":"","worktreePath":"","paneId":"","paneCreatedAt":"","agentId":"","sessionId":""});
        let p1 = pane("p1", root);
        let git_info = git(root, json!([main_worktree(root)]));

        let result = recommend_in_workspace(
            &task,
            std::slice::from_ref(&task),
            std::slice::from_ref(&p1),
            &git_info,
            root,
        );
        assert_eq!(result["pane"]["id"], "p1");
        assert_eq!(result["action"], "assign");
        assert_eq!(result["reason"], "同目录空闲时间最长");

        let mut linked_task = task.clone();
        linked_task["paneId"] = json!("p1");
        linked_task["paneCreatedAt"] = json!("100");
        linked_task["agentId"] = json!("claude");
        let result = recommend_in_workspace(
            &linked_task,
            std::slice::from_ref(&linked_task),
            std::slice::from_ref(&p1),
            &git_info,
            root,
        );
        assert_eq!(result["reason"], "原关联窗格");

        let mut other = task.clone();
        other["id"] = json!("t2");
        other["status"] = json!("in_progress");
        other["projectPath"] = json!("/other");
        other["paneId"] = json!("p1");
        other["paneCreatedAt"] = json!("100");
        let result = recommend_in_workspace(&task, &[task.clone(), other], &[p1], &git_info, root);
        assert!(result.get("pane").is_none());
        assert!(
            result["reason"]
                .as_str()
                .unwrap()
                .contains("暂无可用 Agent")
        );

        let mut branch_task = task.clone();
        branch_task["branch"] = json!("feat/not-checked-out");
        let result =
            recommend_in_workspace(&branch_task, &[branch_task.clone()], &[], &git_info, root);
        assert_eq!(result["action"], "allocate");

        let mut running = task.clone();
        running["id"] = json!("active");
        running["status"] = json!("in_progress");
        let pane = pane("p2", root);
        let result =
            recommend_in_workspace(&task, &[task.clone(), running], &[pane], &git_info, root);
        assert_eq!(result["action"], "allocate");
        assert!(result["reason"].as_str().unwrap().contains("重叠"));
    }

    #[test]
    fn stale_hints_are_ignored_and_review_history_scores_agents() {
        let root = "/repo";
        let mut candidate = pane("p1", root);
        candidate["programStatus"] = json!({
            "state": "idle",
            "updatedAt": 1_000,
            "hints": {"quota": 0}
        });
        let hints = agent_hints(&candidate, 1_001);
        assert_eq!(hints["quota"], 0);
        let stale = agent_hints(&candidate, 121_001);
        assert!(stale.get("quota").is_none());

        let task = json!({"id":"new","title":"fix bug","projectPath":root,"status":"todo","branch":"","worktreePath":"","paneId":"","paneCreatedAt":"","agentId":"","sessionId":""});
        let past = json!({
            "id":"old","title":"fix earlier bug","status":"done","projectPath":root,
            "agentId":"claude","reviews":[{"verdict":"approved","findings":[]}]
        });
        let stats = review_scores(&task, &[task.clone(), past.clone()]);
        assert_eq!(stats.get("claude"), Some(&(1, 1)));
        assert_eq!(task_kind(&task), "fix");
        assert_eq!(task_kind(&json!({"title":"review code"})), "review");
        assert_eq!(task_kind(&json!({"title":"review docs"})), "docs");
        assert_eq!(task_kind(&json!({"title":"回归测试"})), "test");
    }

    #[test]
    fn overlap_helper_handles_empty_and_nested_paths() {
        assert!(workspaces_overlap("/repo", "/repo/sub"));
        assert!(workspaces_overlap("/repo/sub", "/repo"));
        assert!(workspaces_overlap("/repo", "/repo"));
        assert!(!workspaces_overlap("/repo", "/other"));
        assert!(!workspaces_overlap("", "/repo"));
    }
}
