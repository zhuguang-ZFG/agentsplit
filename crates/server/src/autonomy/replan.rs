use super::{
    orchestrator::{
        conflict, field, items, list, note, push_event, run_plan, step_state, validate,
    },
    schema, tasks_bridge as board,
};
use crate::{ApiError, ApiResult, AppState};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) async fn cleanup(state: &AppState, ids: &[String]) {
    if let Err(e) = board::retire(state, ids).await {
        state.log("warn", &format!("重规划任务清理失败：{e}"));
    }
}

pub(super) async fn apply(
    state: &AppState,
    goal: &mut Value,
    run: &mut Value,
    payload: &Value,
) -> ApiResult<(Vec<String>, Vec<String>)> {
    let failed = field(payload, "failedStepId");
    if (!failed.is_empty() && run["steps"][failed]["status"] == "done")
        || payload["replanIndex"].as_u64() != Some(run["replans"].as_u64().unwrap_or(0) + 1)
    {
        return Err(conflict("REPLAN_STALE", "建议已失效"));
    }
    let preserved = items(run)
        .filter(|s| s["status"] == "done" || (s["status"] == "running" && s["id"] != failed))
        .map(|s| field(s, "id").to_owned())
        .collect::<HashSet<_>>();
    let old = run_plan(goal, run)?;
    let proposed = schema::normalize_plan(payload)?;
    let mut definitions = list(old, "steps")
        .iter()
        .filter(|s| preserved.contains(field(s, "id")))
        .cloned()
        .collect::<Vec<_>>();
    definitions.extend(
        list(&proposed, "steps")
            .iter()
            .filter(|s| !preserved.contains(field(s, "id")))
            .cloned(),
    );
    if definitions.len() == preserved.len() {
        return Err(ApiError::new(422, "REPLAN_INVALID", "重规划没有剩余步骤"));
    }
    let validation = validate(goal, &json!({"steps":definitions}), true)?;
    let mut ids = json!({});
    let mut steps = json!({});
    let mut staged = Vec::new();
    let stale = items(run)
        .filter(|s| !preserved.contains(field(s, "id")))
        .map(|s| field(s, "taskId").to_owned())
        .collect::<Vec<_>>();
    for sid in list(&validation, "order").iter().filter_map(Value::as_str) {
        let def = super::orchestrator::step_def(&validation["plan"], sid)?;
        if preserved.contains(sid) {
            ids[sid] = run["steps"][sid]["taskId"].clone();
            steps[sid] = run["steps"][sid].clone();
            continue;
        }
        let mut next = def.clone();
        if next["isolation"] == "worktree" && field(&next, "branch").is_empty() {
            next["branch"] = json!(format!(
                "agentsplit/{}/r{}/{sid}",
                field(goal, "id"),
                payload["replanIndex"]
            ));
        }
        let created = board::ensure(state, goal, &next, &mut ids).await;
        if let Some(tid) = ids[sid].as_str() {
            staged.push(tid.to_owned());
        }
        if let Err(e) = created {
            cleanup(state, &staged).await;
            return Err(e);
        }
        steps[sid] = step_state(def, &ids[sid]);
    }
    goal["taskIds"] = ids;
    let plan = goal["plans"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|p| p["revision"] == run["planRevision"])
        .unwrap();
    plan["steps"] = validation["plan"]["steps"].clone();
    run["steps"] = steps;
    run["status"] = json!("running");
    run["replans"] = payload["replanIndex"].clone();
    let msg = format!("重规划 #{}：{}", run["replans"], field(payload, "summary"));
    note(run, &msg);
    push_event(run, "replanned", msg);
    Ok((staged, stale))
}
