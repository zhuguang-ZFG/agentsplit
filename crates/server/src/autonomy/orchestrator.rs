use super::{integration, llm, plan, replan, schema, store, tasks_bridge as board, verify};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, sync::Arc};
use tokio::sync::Mutex;

pub(crate) type ProgressSink = Arc<dyn Fn(String) + Send + Sync>;

const DEFAULT_MAX_PARALLEL: u64 = 2;
const DEFAULT_MAX_ATTEMPTS: u64 = 3;
const DEFAULT_MAX_REPLANS: u64 = 2;
const DECISION_DEFAULT_OPTIONS: &[(&str, &str, &str)] = &[
    ("retry", "重试该步骤", "retry"),
    ("skip", "跳过（视为完成）", "skip"),
    ("cancel", "终止本次运行", "cancel"),
];

pub(crate) struct Orchestrator {
    store: JsonStore,
    mutations: Mutex<()>,
    // Only one verification pass for a run at once. Leave cancellation responsive during I/O.
    reconciling: std::sync::Mutex<HashSet<String>>,
}
struct Pass<'a>(&'a Orchestrator, &'a str);
impl Drop for Pass<'_> {
    fn drop(&mut self) {
        self.0.reconciling.lock().unwrap().remove(self.1);
    }
}
fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

fn compact(text: impl Into<String>, max: usize) -> String {
    text.into()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}

fn err(code: &str, status: u16, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn bad(message: impl Into<String>) -> ApiError {
    err("INVALID_ARGUMENTS", 400, message)
}

pub(super) fn conflict(code: &str, message: impl Into<String>) -> ApiError {
    err(code, 409, message)
}

pub(super) fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value[key].as_array().map(Vec::as_slice).unwrap_or_default()
}
pub(super) fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
fn string(value: &Value, key: &str) -> String {
    field(value, key).into()
}
pub(super) fn items(v: &Value) -> impl Iterator<Item = &Value> {
    v["steps"].as_object().into_iter().flat_map(|o| o.values())
}
fn find<'a>(data: &'a Value, key: &str, id: &str) -> ApiResult<&'a Value> {
    list(data, key)
        .iter()
        .find(|x| x["id"] == id)
        .ok_or_else(|| {
            err(
                match key {
                    "goals" => "GOAL_NOT_FOUND",
                    "runs" => "RUN_NOT_FOUND",
                    _ => "DECISION_NOT_FOUND",
                },
                404,
                format!("记录不存在：{id}"),
            )
        })
}
fn save_record(data: &mut Value, key: &str, record: Value) {
    let rows = data[key].as_array_mut().unwrap();
    if let Some(entry) = rows.iter_mut().find(|x| x["id"] == record["id"]) {
        *entry = record;
        return;
    }
    let limit = if key == "decisions" { 500 } else { 100 };
    if rows.len() >= limit
        && let Some(index) = rows.iter().position(|v| {
            !matches!(
                field(v, "status"),
                "open" | "paused" | "running" | "blocked"
            )
        })
    {
        rows.remove(index);
    }
    rows.push(record);
}
fn append(record: &mut Value, key: &str, item: Value, limit: usize) {
    if !record[key].is_array() {
        record[key] = json!([]);
    }
    let entries = record[key].as_array_mut().unwrap();
    entries.push(item);
    let drop = entries.len().saturating_sub(limit);
    entries.drain(..drop);
}
pub(super) fn note(run: &mut Value, text: impl Into<String>) {
    append(
        run,
        "context",
        json!({"at":now_iso(),"text":compact(text,800)}),
        40,
    );
}
pub(super) fn push_event(run: &mut Value, kind: &str, text: impl Into<String>) {
    let now = now_iso();
    append(
        run,
        "events",
        json!({"at":now,"type":kind,"text":compact(text,400)}),
        400,
    );
    run["updatedAt"] = json!(now);
}
fn is_valid_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 100
        && !branch.starts_with('-')
        && !branch.ends_with('.')
        && !branch.contains("..")
        && branch
            .split('/')
            .all(|s| !s.is_empty() && !s.starts_with('.') && !s.ends_with(".lock"))
        && branch
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
}
fn policy_for(goal: &Value, options: &Value) -> ApiResult<Value> {
    let policy = normalize_policy(options.get("policy"), Some(&goal["policy"]));
    if policy["riskTier"] != goal["policy"]["riskTier"]
        || policy["integration"] != goal["policy"]["integration"]
    {
        return Err(err(
            "POLICY_CONFLICT",
            409,
            "风险等级和集成目标仅能在创建目标时指定",
        ));
    }
    Ok(policy)
}
fn normalize_policy(input: Option<&Value>, base: Option<&Value>) -> Value {
    let base = base.cloned().unwrap_or_else(|| json!({}));
    let merged = match input {
        Some(Value::Object(map)) => {
            let mut out = base.as_object().cloned().unwrap_or_default();
            for (k, v) in map {
                out.insert(k.clone(), v.clone());
            }
            Value::Object(out)
        }
        _ => base,
    };
    let max_parallel = merged
        .get("maxParallel")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_MAX_PARALLEL)
        .clamp(1, 6);
    let max_attempts = merged
        .get("maxAttempts")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_MAX_ATTEMPTS)
        .clamp(1, 10);
    let auto_replan = match merged
        .get("autoReplan")
        .and_then(Value::as_str)
        .unwrap_or("off")
    {
        "auto" => "auto",
        "propose" => "propose",
        _ => "off",
    };
    let max_replans = merged
        .get("maxReplans")
        .and_then(Value::as_i64)
        .unwrap_or(DEFAULT_MAX_REPLANS as i64)
        .clamp(0, 5);
    let mut out = merged.as_object().cloned().unwrap_or_default();
    out.insert("maxParallel".into(), json!(max_parallel));
    out.insert("maxAttempts".into(), json!(max_attempts));
    out.insert("autoReplan".into(), json!(auto_replan));
    out.insert("maxReplans".into(), json!(max_replans));
    if !out.contains_key("autoVerify") {
        out.insert("autoVerify".into(), json!(true));
    }
    if !out.contains_key("send") {
        out.insert("send".into(), json!(true));
    }
    Value::Object(out)
}

fn current_plan(goal: &Value) -> ApiResult<&Value> {
    list(goal, "plans")
        .iter()
        .find(|p| p["revision"] == goal["planRevision"])
        .ok_or_else(|| conflict("PLAN_NOT_APPROVED", "目标缺少当前计划"))
}
pub(super) fn run_plan<'a>(goal: &'a Value, run: &Value) -> ApiResult<&'a Value> {
    list(goal, "plans")
        .iter()
        .find(|p| p["revision"] == run["planRevision"])
        .ok_or_else(|| conflict("PLAN_NOT_APPROVED", "运行缺少对应的计划"))
}
pub(super) fn step_def<'a>(plan: &'a Value, sid: &str) -> ApiResult<&'a Value> {
    list(plan, "steps")
        .iter()
        .find(|s| s["id"] == sid)
        .ok_or_else(|| conflict("RUN_CONFLICT", "步骤不在当前计划中"))
}
fn active(run: &Value) -> ApiResult<()> {
    if matches!(field(run, "status"), "cancelled" | "completed") {
        Err(conflict("RUN_CONFLICT", "运行已结束"))
    } else {
        Ok(())
    }
}
fn has_open(data: &Value, rid: &str) -> bool {
    list(data, "decisions")
        .iter()
        .any(|d| d["runId"] == rid && d["status"] == "open")
}
fn decision(
    run: &mut Value,
    sid: &str,
    kind: &str,
    title: impl Into<String>,
    detail: impl Into<String>,
    options: Vec<Value>,
) -> Value {
    if !sid.is_empty() && run["steps"][sid].is_object() {
        run["steps"][sid]["status"] = json!("escalated");
    }
    run["status"] = json!("blocked");
    let title = compact(title, 500);
    push_event(run, kind, &title);
    let recommended = options.first().map(|o| field(o, "id")).unwrap_or("");
    json!({"id":id("dec"),"runId":run["id"],"stepId":sid,"kind":kind,"title":title,"detail":compact(detail,2000),"options":options,"recommended":recommended,"status":"open","source":"system","createdAt":now_iso()})
}
fn default_decision_options() -> Vec<Value> {
    DECISION_DEFAULT_OPTIONS
        .iter()
        .map(|(id, label, effect)| json!({"id":id,"label":label,"effect":effect}))
        .collect()
}

pub(super) fn step_state(step: &Value, task: &Value) -> Value {
    json!({"id":step["id"],"title":step["title"],"taskId":task,"status":"pending","attempts":0,"deps":step["deps"],"verification":null,"lastReport":null,"summary":""})
}
fn context(run: &Value) -> Value {
    let done = items(run)
        .filter(|s| s["status"] == "done")
        .map(|s| json!({"id":s["id"],"title":s["title"],"summary":s["summary"]}))
        .collect::<Vec<_>>();
    let notes = list(run, "context");
    json!({"runId":run["id"],"title":run["title"],"status":run["status"],"openEscalations":run["status"]=="blocked","completedSteps":done,"notes":notes[notes.len().saturating_sub(20)..].iter().map(|n|&n["text"]).collect::<Vec<_>>()})
}
fn template(goal: &Value, checks: &[String]) -> Value {
    let title = field(goal, "title");
    let brief = field(goal, "brief");
    let defaults = if checks.is_empty() {
        json!({"manualGate":true})
    } else {
        json!({"commands":&checks[..checks.len().min(3)]})
    };
    let mut steps = list(goal, "steps").to_vec();
    if !steps.is_empty() {
        for (index, step) in steps.iter_mut().enumerate() {
            if let Some(text) = step.as_str() {
                *step =
                    json!({"title":text,"spec":if index==0 && !brief.is_empty(){brief}else{text}});
            }
            if !step.is_object() {
                continue;
            }
            if index > 0 && step["deps"].is_null() {
                step["deps"] = json!([format!("s{index}")]);
            }
            if list(&step["acceptance"], "commands").is_empty()
                && step["acceptance"]["manualGate"] != true
                && !step["acceptance"].is_array()
            {
                step["acceptance"] = defaults.clone();
            }
        }
        return json!({"steps":steps});
    }
    let l3 = goal["policy"]["riskTier"] == "L3";
    let isolation = if l3 { "worktree" } else { "shared" };
    let acceptance = if checks.is_empty() {
        json!({"commands":["node --version"]})
    } else {
        defaults
    };
    json!({"steps":[
        {"id":"s1","title":"梳理现状与改动方案","spec":format!("阅读与「{title}」相关的代码与测试，明确改动文件与方案，不修改业务文件。{brief}"),"isolation":isolation,"acceptance":if l3{acceptance.clone()}else{json!({"manualGate":true})},"estimateUsd":0.3},
        {"id":"s2","title":title,"spec":format!("{title}。{brief} 修改后自行运行相关检查。"),"deps":["s1"],"isolation":"worktree","acceptance":acceptance,"estimateUsd":1.0},
        {"id":"s3","title":"回归验证与结果整理","spec":format!("核对「{title}」的实现与验收标准，运行回归检查并整理结果。"),"deps":["s2"],"isolation":isolation,"acceptance":acceptance,"estimateUsd":0.4}
    ]})
}
pub(super) fn validate(goal: &Value, raw: &Value, serialize: bool) -> ApiResult<Value> {
    let plan = schema::normalize_plan(raw)?;
    let forbidden = list(&goal["constraints"], "forbiddenPaths")
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let validation = plan::validate_plan(
        &plan,
        goal["constraints"]["budgetUsd"]
            .as_f64()
            .unwrap_or_default(),
        &forbidden,
        serialize,
    );
    if validation["ok"] != true {
        let mut failure = err(
            "PLAN_INVALID",
            422,
            format!(
                "计划校验失败：{}",
                field(&validation["errors"][0], "message")
            ),
        );
        failure.body.details = Some(validation);
        return Err(failure);
    }
    Ok(validation)
}
pub(super) fn task_create_body(goal: &Value, step: &Value, task_ids: &Value) -> Value {
    let acceptance = step.get("acceptance").cloned().unwrap_or_else(|| json!({}));
    let commands = acceptance
        .get("commands")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let manual = acceptance
        .get("manualGate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let acceptance_text = if !commands.is_empty() {
        commands
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" && ")
    } else if manual {
        "人工确认".to_string()
    } else {
        String::new()
    };
    let mut deps = Vec::new();
    for dep in step
        .get("deps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if let Some(task_id) = task_ids
            .get(dep)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            deps.push(json!(task_id));
        }
    }
    let mut body = json!({
        "title": compact(string(step, "title"), 300),
        "description": compact(step.get("prompt").and_then(Value::as_str).unwrap_or_else(|| step.get("spec").and_then(Value::as_str).unwrap_or_else(|| step.get("title").and_then(Value::as_str).unwrap_or(""))), 4000),
        "projectPath": string(goal, "projectPath"),
        "priority": if string(step, "risk") == "high" { "high" } else { "normal" },
        "acceptance": compact(acceptance_text, 3900),
        "dependencies": deps,
    });
    if string(step, "isolation") == "worktree" {
        let branch = string(step, "branch");
        body["branch"] = json!(if branch.is_empty() {
            format!("agentsplit/{}/{}", string(goal, "id"), string(step, "id"))
        } else {
            branch
        });
    }
    body
}

impl Orchestrator {
    pub(crate) fn new(home: &Path) -> ApiResult<Self> {
        Ok(Self {
            store: store::store(home)?,
            mutations: Mutex::new(()),
            reconciling: Default::default(),
        })
    }
    async fn read(&self) -> ApiResult<Value> {
        let store = self.store.clone();
        Ok(tokio::task::spawn_blocking(move || store.read()).await??)
    }
    // Compare against the on-disk generation as well as serializing mutations locally.
    async fn save(&self, mut data: Value) -> ApiResult<()> {
        let store = self.store.clone();
        let revision = data["revision"].as_u64().unwrap_or_default();
        data["revision"] = json!(revision + 1);
        data["updatedAt"] = json!(now_iso());
        tokio::task::spawn_blocking(move || {
            store.update(|current| {
                if current["revision"].as_u64().unwrap_or_default() != revision {
                    return Err(StoreError::new(
                        "RUN_CONFLICT",
                        409,
                        "运行状态已被修改，请刷新",
                    ));
                }
                Ok(data)
            })
        })
        .await??;
        Ok(())
    }
    pub(super) async fn list_goals(&self, _: &AppState) -> ApiResult<Vec<Value>> {
        Ok(list(&self.read().await?, "goals")
            .iter()
            .rev()
            .cloned()
            .collect())
    }
    pub(super) async fn get_goal(&self, _: &AppState, gid: &str) -> ApiResult<Value> {
        Ok(find(&self.read().await?, "goals", gid)?.clone())
    }
    pub(super) async fn list_runs(&self, _: &AppState, gid: Option<&str>) -> ApiResult<Vec<Value>> {
        Ok(list(&self.read().await?, "runs")
            .iter()
            .rev()
            .filter(|r| gid.is_none_or(|g| g.is_empty() || r["goalId"] == g))
            .cloned()
            .collect())
    }
    pub(super) async fn get_run(&self, _: &AppState, rid: &str) -> ApiResult<Value> {
        Ok(find(&self.read().await?, "runs", rid)?.clone())
    }
    pub(super) async fn list_decisions(&self, _: &AppState, status: &str) -> ApiResult<Vec<Value>> {
        Ok(list(&self.read().await?, "decisions")
            .iter()
            .rev()
            .filter(|d| status.is_empty() || d["status"] == status)
            .cloned()
            .collect())
    }
    pub(super) async fn get_run_context(&self, state: &AppState, rid: &str) -> ApiResult<Value> {
        Ok(context(&self.get_run(state, rid).await?))
    }
    pub(super) async fn append_run_context(
        &self,
        _: &AppState,
        rid: &str,
        text: &str,
    ) -> ApiResult<Value> {
        if text.trim().is_empty() {
            return Err(bad("上下文内容不能为空"));
        }
        let _guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut run = find(&data, "runs", rid)?.clone();
        note(&mut run, text);
        let out = context(&run);
        save_record(&mut data, "runs", run);
        self.save(data).await?;
        Ok(out)
    }
    pub(crate) async fn create_goal(&self, _state: &AppState, input: Value) -> ApiResult<Value> {
        let title = compact(
            input.get("title").and_then(Value::as_str).unwrap_or(""),
            200,
        );
        if title.is_empty() {
            return Err(bad("目标标题不能为空"));
        }
        let raw_project = input
            .get("projectPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let project_path = std::path::PathBuf::from(raw_project);
        if !project_path.is_absolute() || !project_path.is_dir() {
            return Err(bad(format!("目标工程目录无效：{raw_project}")));
        }
        let project_path = project_path.canonicalize().unwrap_or(project_path);
        let constraints = input
            .get("constraints")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let forbidden = constraints
            .get("forbiddenPaths")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect::<Vec<_>>();
        let protected = constraints
            .get("protectedBranches")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let mut policy = normalize_policy(input.get("policy"), None);
        let risk_tier = input
            .pointer("/policy/riskTier")
            .and_then(Value::as_str)
            .unwrap_or("L1");
        let risk_tier = if ["L0", "L1", "L2", "L3"].contains(&risk_tier) {
            risk_tier
        } else {
            "L1"
        };
        policy["riskTier"] = json!(risk_tier);
        if risk_tier == "L3" {
            let integration = policy.get("integration").cloned().unwrap_or(Value::Null);
            let branch = integration
                .get("branch")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let base = integration
                .get("base")
                .and_then(Value::as_str)
                .unwrap_or("main")
                .trim()
                .to_string();
            if !integration.is_object() || branch.is_empty() {
                return Err(bad("L3 目标需要显式填写集成分支"));
            }
            if !is_valid_branch(&branch) {
                return Err(bad(format!("集成分支名不合法：{branch}")));
            }
            let base = if base.is_empty() {
                "main".to_string()
            } else {
                base
            };
            if !is_valid_branch(&base) {
                return Err(bad("集成基线不合法"));
            }
            if branch == base {
                return Err(bad("集成分支不能与基线分支相同"));
            }
            let mut protected_set: HashSet<String> = ["main", "master", "develop", "release"]
                .into_iter()
                .map(str::to_string)
                .collect();
            for p in &protected {
                protected_set.insert(p.to_lowercase());
            }
            if protected_set.contains(&branch.to_lowercase()) {
                return Err(err(
                    "PROTECTED_BRANCH",
                    403,
                    format!("集成分支 {branch} 属于保护分支"),
                ));
            }
            policy["integration"] = json!({"branch": branch, "base": base, "openPr": integration.get("openPr").and_then(Value::as_bool).unwrap_or(false)});
        }
        let goal = json!({
            "id": id("goal"),
            "title": title,
            "brief": compact(input.get("brief").or_else(|| input.get("description")).and_then(Value::as_str).unwrap_or(""), 4000),
            "projectPath": crate::state::display_path(&project_path),
            "constraints": {
                "budgetUsd": constraints.get("budgetUsd").and_then(Value::as_f64).unwrap_or(0.0).max(0.0),
                "forbiddenPaths": forbidden,
                "protectedBranches": protected,
            },
            "policy": policy,
            "steps": input.get("steps").cloned(),
            "status": "draft",
            "planRevision": 0,
            "approvedRevision": 0,
            "plans": [],
            "taskIds": {},
            "activeRunId": "",
            "createdAt": now_iso(),
            "updatedAt": now_iso(),
        });

        let _guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        save_record(&mut data, "goals", goal.clone());
        self.save(data).await?;
        Ok(goal)
    }
    pub(super) async fn plan_goal(
        &self,
        state: &AppState,
        gid: &str,
        body: Value,
        progress: Option<ProgressSink>,
    ) -> ApiResult<Value> {
        let mut goal = self.get_goal(state, gid).await?;
        if matches!(field(&goal, "status"), "running" | "completed") {
            return Err(conflict("RUN_CONFLICT", "目标正在运行或已完成"));
        }
        let mut planner = "template".to_string();
        let mut llm_meta = None;
        let mut fallback = None;
        let raw = if !body["plan"].is_null() {
            body["plan"].clone()
        } else if body["steps"].is_array() {
            json!({"steps":body["steps"],"openQuestions":body["openQuestions"]})
        } else {
            let checks = verify::suggest_verify_commands(field(&goal, "projectPath")).await;
            if body["planner"] == "llm" || body["useLlm"] == true {
                match llm::generate(state, &goal, &body, &checks, "", progress).await {
                    Ok(mut result) => {
                        planner = string(&result, "planner");
                        let plan = result["plan"].take();
                        result.as_object_mut().unwrap().remove("plan");
                        llm_meta = Some(result);
                        plan
                    }
                    Err(e) if body["fallbackToTemplate"] == true => {
                        fallback = Some(compact(e.body.error, 300));
                        planner = "template-fallback".into();
                        template(&goal, &checks)
                    }
                    Err(e) => return Err(e),
                }
            } else {
                template(&goal, &checks)
            }
        };
        let _guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        if find(&data, "goals", gid)? != &goal {
            return Err(conflict("RUN_CONFLICT", "目标已变化，请重新规划"));
        }
        let mut validation = match validate(&goal, &raw, body["autoSerialize"] != false) {
            Ok(v) => v,
            Err(e) => {
                if let Some(v) = &e.body.details {
                    goal["lastValidation"] = json!({"errors":v["errors"],"warnings":v["warnings"],"checkedAt":now_iso()});
                    save_record(&mut data, "goals", goal);
                    self.save(data).await?;
                }
                return Err(e);
            }
        };
        let plan = validation.as_object_mut().unwrap().remove("plan").unwrap();
        let revision = goal["planRevision"].as_u64().unwrap_or(0) + 1;
        let mut entry = json!({"revision":revision,"planner":planner,"createdAt":now_iso(),"steps":plan["steps"],"openQuestions":plan["openQuestions"],"validation":{"warnings":validation["warnings"],"estimateUsd":validation["estimateUsd"]}});
        if let Some(meta) = llm_meta {
            entry["llm"] = meta;
        }
        if let Some(reason) = fallback {
            entry["llmFallbackReason"] = json!(reason);
        }
        append(&mut goal, "plans", entry, 10);
        goal["planRevision"] = json!(revision);
        goal["status"] = json!("planned");
        goal["updatedAt"] = json!(now_iso());
        goal["taskIds"] = json!({});
        goal["lastValidation"] = Value::Null;
        save_record(&mut data, "goals", goal.clone());
        self.save(data).await?;
        Ok(json!({"goal":goal,"plan":plan,"validation":validation}))
    }
    pub(super) async fn approve_plan(
        &self,
        state: &AppState,
        gid: &str,
        body: Value,
    ) -> ApiResult<Value> {
        let _guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut goal = find(&data, "goals", gid)?.clone();
        if !matches!(field(&goal, "status"), "planned" | "approved") {
            return Err(conflict("RUN_CONFLICT", "请先生成计划"));
        }
        let plan = current_plan(&goal)?.clone();
        if body.get("revision").is_some_and(|v| v != &plan["revision"])
            || body
                .get("planRevision")
                .is_some_and(|v| v != &plan["revision"])
        {
            return Err(conflict("RUN_CONFLICT", "计划版本已变化"));
        }
        let policy = policy_for(&goal, &body)?;
        let order = schema::topological_order(list(&plan, "steps"))
            .ok_or_else(|| err("PLAN_INVALID", 422, "计划依赖存在循环"))?;
        let mut ids = goal["taskIds"].clone();
        for sid in order {
            let step = step_def(&plan, &sid)?;
            let result = board::ensure(state, &goal, step, &mut ids).await;
            if goal["taskIds"][&sid] != ids[&sid] {
                goal["taskIds"][&sid] = ids[&sid].clone();
                save_record(&mut data, "goals", goal.clone());
                self.save(data).await?;
                data = self.read().await?;
                if find(&data, "goals", gid)? != &goal {
                    return Err(conflict("RUN_CONFLICT", "计划版本已变化"));
                }
            }
            result?;
        }
        goal["approvedRevision"] = plan["revision"].clone();
        goal["status"] = json!("approved");
        goal["policy"] = policy;
        goal["updatedAt"] = json!(now_iso());
        save_record(&mut data, "goals", goal.clone());
        self.save(data).await?;
        Ok(json!({"goal":goal,"taskIds":ids}))
    }
    pub(super) async fn start_run(
        &self,
        state: &AppState,
        gid: &str,
        body: Value,
    ) -> ApiResult<Value> {
        if body["autoApprove"] == true && self.get_goal(state, gid).await?["status"] == "planned" {
            self.approve_plan(state, gid, body.clone()).await?;
        }
        let guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut goal = find(&data, "goals", gid)?.clone();
        if !field(&goal, "activeRunId").is_empty() {
            let previous = find(&data, "runs", field(&goal, "activeRunId"))?;
            active(previous)?;
            return Ok(previous.clone());
        }
        if goal["status"] != "approved" || goal["planRevision"] != goal["approvedRevision"] {
            return Err(conflict("PLAN_NOT_APPROVED", "请先批准当前计划"));
        }
        let plan = current_plan(&goal)?;
        let mut steps = json!({});
        for step in list(plan, "steps") {
            let sid = field(step, "id");
            let tid = &goal["taskIds"][sid];
            if tid.as_str().is_none_or(str::is_empty) {
                return Err(conflict("PLAN_NOT_APPROVED", "步骤尚未绑定任务"));
            }
            steps[sid] = step_state(step, tid);
        }
        let rid = id("run");
        let policy = policy_for(&goal, &body)?;
        let mut run = json!({"id":rid,"goalId":gid,"projectPath":goal["projectPath"],"title":goal["title"],"planRevision":plan["revision"],"status":"running","policy":policy,"steps":steps,"events":[],"context":[],"replans":0,"createdAt":now_iso()});
        push_event(
            &mut run,
            "run-started",
            format!("运行已启动（计划版本 v{}）", plan["revision"]),
        );
        goal["status"] = json!("running");
        goal["updatedAt"] = json!(now_iso());
        goal["activeRunId"] = json!(rid);
        save_record(&mut data, "goals", goal);
        save_record(&mut data, "runs", run);
        self.save(data).await?;
        drop(guard);
        self.reconcile(state, &rid).await
    }
    pub(super) async fn escalate_run(
        &self,
        _: &AppState,
        rid: &str,
        body: Value,
    ) -> ApiResult<Value> {
        let title = body["question"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| field(&body, "title"));
        if title.trim().is_empty() {
            return Err(bad("升级问题不能为空"));
        }
        let _guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut run = find(&data, "runs", rid)?.clone();
        active(&run)?;
        let sid = field(&body, "stepId");
        if !sid.is_empty()
            && (!run["steps"][sid].is_object() || run["steps"][sid]["status"] == "done")
        {
            return Err(bad("该步骤不存在或已结束"));
        }
        let mut options = list(&body, "options").to_vec();
        if options.is_empty() {
            options = default_decision_options();
        }
        if options.len() > 30
            || options.iter().any(|o| {
                field(o, "id").is_empty()
                    || !matches!(field(o, "effect"), "" | "retry" | "skip" | "cancel")
            })
        {
            return Err(bad("无效的升级选项"));
        }
        let kind = body["kind"].as_str().unwrap_or("escalation");
        let mut d = decision(&mut run, sid, kind, title, field(&body, "detail"), options);
        if list(&d, "options")
            .iter()
            .any(|o| o["id"] == body["recommended"])
        {
            d["recommended"] = body["recommended"].clone();
        }
        save_record(&mut data, "decisions", d);
        save_record(&mut data, "runs", run.clone());
        self.save(data).await?;
        Ok(run)
    }
    async fn cancel(&self, state: &AppState, data: &mut Value, run: &mut Value) -> ApiResult<()> {
        run["status"] = json!("cancelled");
        run["endedAt"] = json!(now_iso());
        for s in run["steps"].as_object_mut().unwrap().values_mut() {
            if s["status"] != "done" {
                s["status"] = json!("cancelled");
            }
        }
        for d in data["decisions"].as_array_mut().unwrap() {
            if d["runId"] == run["id"] && d["status"] == "open" {
                d["status"] = json!("superseded");
            }
        }
        let mut goal = find(data, "goals", field(run, "goalId"))?.clone();
        goal["activeRunId"] = json!("");
        goal["status"] = json!("cancelled");
        save_record(data, "goals", goal);
        push_event(run, "cancelled", "运行已终止");
        let warnings = board::release(state, run)
            .await
            .unwrap_or_else(|e| vec![e.to_string()]);
        for msg in warnings {
            push_event(run, "task-cleanup-warning", msg);
        }
        Ok(())
    }
    pub(super) async fn run_action(
        &self,
        state: &AppState,
        rid: &str,
        action: &str,
        body: Value,
    ) -> ApiResult<Value> {
        if action == "reconcile" {
            return self.reconcile(state, rid).await;
        }
        if action == "replan" {
            self.replan(state, rid, &body).await?;
            return self.reconcile(state, rid).await;
        }
        let guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut run = find(&data, "runs", rid)?.clone();
        match action {
            "pause" if run["status"] == "running" => {
                run["status"] = json!("paused");
                push_event(&mut run, "paused", "人工暂停，停止派发新步骤");
            }
            "resume" if run["status"] == "paused" || run["status"] == "blocked" => {
                if has_open(&data, rid) {
                    return Err(conflict("RUN_CONFLICT", "请先处理该运行的待决问题"));
                }
                run["status"] = json!("running");
                push_event(&mut run, "resumed", "继续运行");
            }
            "cancel" if active(&run).is_ok() => self.cancel(state, &mut data, &mut run).await?,
            "cancel" | "pause" | "resume" => return Ok(run),
            _ => return Err(ApiError::not_found()),
        }
        save_record(&mut data, "runs", run.clone());
        self.save(data).await?;
        drop(guard);
        if action == "resume" {
            self.reconcile(state, rid).await
        } else {
            Ok(run)
        }
    }
    pub(super) async fn answer_decision(
        &self,
        state: &AppState,
        did: &str,
        body: Value,
    ) -> ApiResult<Value> {
        let guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut d = find(&data, "decisions", did)?.clone();
        if d["status"] != "open" {
            return Err(conflict("DECISION_CLOSED", "该决策已处理"));
        }
        let rid = string(&d, "runId");
        let sid = string(&d, "stepId");
        let mut run = find(&data, "runs", &rid)?.clone();
        active(&run)?;
        let option_id = body["optionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| field(&d, "recommended"));
        let option = list(&d, "options")
            .iter()
            .find(|o| o["id"] == option_id)
            .ok_or_else(|| bad("未知选项"))?;
        let effect = option["effect"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("retry")
            .to_owned();
        let text = compact(field(&body, "text"), 500);
        let msg = format!("人工决定：{} {text}", field(option, "label"));
        let answer = json!({"optionId":option_id,"effect":effect,"text":text,"actor":body["actor"].as_str().unwrap_or("user"),"at":now_iso()});
        d["status"] = json!("answered");
        d["answer"] = answer;
        save_record(&mut data, "decisions", d.clone());
        let mut retire = Vec::new();
        let mut staged = Vec::new();
        if effect == "cancel" {
            self.cancel(state, &mut data, &mut run).await?;
        } else {
            let mut goal = find(&data, "goals", field(&run, "goalId"))?.clone();
            if effect == "apply_replan" {
                if d["kind"] != "plan_replan" || !d["payload"].is_object() || has_open(&data, &rid)
                {
                    return Err(conflict("REPLAN_STALE", "请先解决其他待决问题"));
                }
                (staged, retire) = replan::apply(state, &mut goal, &mut run, &d["payload"]).await?;
            } else if !sid.is_empty() {
                let tid = string(&run["steps"][&sid], "taskId");
                let skip = effect == "skip";
                if let Err(e) =
                    board::set_status(state, &tid, if skip { "done" } else { "todo" }).await
                {
                    if e.body.code.as_deref() != Some("TASK_NOT_FOUND") {
                        return Err(e);
                    }
                    let mut ids = goal["taskIds"].clone();
                    ids.as_object_mut().unwrap().remove(&sid);
                    if !skip {
                        let step = step_def(run_plan(&goal, &run)?, &sid)?;
                        board::ensure(state, &goal, step, &mut ids).await?;
                        staged.push(string(&ids, &sid));
                    }
                    run["steps"][&sid]["taskId"] = json!(field(&ids, &sid));
                    goal["taskIds"] = ids;
                }
                if skip {
                    run["steps"][&sid]["status"] = json!("done");
                    run["steps"][&sid]["summary"] = json!(if text.is_empty() {
                        "人工标记通过"
                    } else {
                        &text
                    });
                } else {
                    run["steps"][&sid]["status"] = json!("pending");
                    let max = run["policy"]["maxAttempts"].as_u64().unwrap_or(3);
                    if run["steps"][&sid]["attempts"].as_u64().unwrap_or(0) >= max {
                        run["steps"][&sid]["attempts"] = json!(max.saturating_sub(1));
                    }
                }
                run["steps"][&sid]["humanNote"] = json!(msg);
            }
            save_record(&mut data, "goals", goal);
            run["status"] = json!(if has_open(&data, &rid) {
                "blocked"
            } else {
                "running"
            });
            note(&mut run, &msg);
        }
        push_event(&mut run, "decision", msg);
        save_record(&mut data, "runs", run.clone());
        if let Err(e) = self.save(data).await {
            replan::cleanup(state, &staged).await;
            return Err(e);
        }
        replan::cleanup(state, &retire).await;
        drop(guard);
        if run["status"] == "running" {
            self.reconcile(state, &rid).await?;
        }
        Ok(d)
    }
    async fn replan(&self, state: &AppState, rid: &str, body: &Value) -> ApiResult<()> {
        let data = self.read().await?;
        let snapshot = find(&data, "runs", rid)?;
        active(snapshot)?;
        let mut goal = find(&data, "goals", field(snapshot, "goalId"))?.clone();
        let failed = body["failedStepId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                items(snapshot)
                    .find(|s| s["status"] == "escalated")
                    .map(|s| field(s, "id"))
            })
            .unwrap_or_default();
        if !failed.is_empty()
            && (!snapshot["steps"][failed].is_object()
                || snapshot["steps"][failed]["status"] == "done")
        {
            return Err(conflict("REPLAN_STALE", "失败步骤不存在或已完成"));
        }
        if has_open(&data, rid) {
            return Err(conflict("RUN_CONFLICT", "请先处理该运行的待决问题"));
        }
        let checks = verify::suggest_verify_commands(field(&goal, "projectPath")).await;
        let reason = compact(field(body, "reason"), 500);
        let extra = format!(
            "请重规划剩余步骤。原因：{reason}。失败步骤：{failed}。保留已完成及其他正在执行的步骤，给出完整计划。原计划：{}。运行状态：{}",
            run_plan(&goal, snapshot)?,
            context(snapshot)
        );
        let result = llm::generate(state, &goal, body, &checks, &extra, None).await?;
        let payload = json!({"steps":result["plan"]["steps"],"summary":result["plan"]["summary"].as_str().unwrap_or("调整剩余步骤"),"provider":result["provider"],"reason":reason,"failedStepId":failed,"replanIndex":snapshot["replans"].as_u64().unwrap_or_default()+1});
        let guard = self.mutations.lock().await;
        let mut fresh = self.read().await?;
        let mut run = find(&fresh, "runs", rid)?.clone();
        if &run != snapshot || find(&fresh, "goals", field(&run, "goalId"))? != &goal {
            return Err(conflict("REPLAN_STALE", "运行状态已变化"));
        }
        let (staged, retire) = if body["mode"] == "auto" {
            let changes = replan::apply(state, &mut goal, &mut run, &payload).await?;
            save_record(&mut fresh, "goals", goal);
            changes
        } else {
            let mut options = default_decision_options();
            options.insert(
                0,
                json!({"id":"apply_replan","label":"应用新计划并继续","effect":"apply_replan"}),
            );
            let mut d = decision(
                &mut run,
                failed,
                "plan_replan",
                format!("AI 重规划建议：{}", field(&payload, "summary")),
                reason,
                options,
            );
            d["payload"] = payload;
            save_record(&mut fresh, "decisions", d);
            (Vec::new(), Vec::new())
        };
        save_record(&mut fresh, "runs", run);
        if let Err(e) = self.save(fresh).await {
            replan::cleanup(state, &staged).await;
            return Err(e);
        }
        drop(guard);
        replan::cleanup(state, &retire).await;
        Ok(())
    }

    pub(super) async fn report_step_result(
        &self,
        state: &AppState,
        rid: &str,
        body: Value,
    ) -> ApiResult<Value> {
        let sid = field(&body, "stepId");
        if !matches!(field(&body, "status"), "done" | "failed" | "blocked") {
            return Err(bad("status 须为 done、failed 或 blocked"));
        }
        self.finish_step(state, rid, sid, Some(&body)).await?;
        self.reconcile(state, rid).await
    }
    async fn finish_step(
        &self,
        state: &AppState,
        rid: &str,
        sid: &str,
        report: Option<&Value>,
    ) -> ApiResult<()> {
        let data = self.read().await?;
        let before = find(&data, "runs", rid)?;
        active(before)?;
        let step = &before["steps"][sid];
        if !step.is_object() {
            return Err(bad("运行中不存在该步骤"));
        }
        if step["status"] != "running" {
            return Err(conflict("RUN_CONFLICT", "步骤当前不接受回报"));
        }
        let goal = find(&data, "goals", field(before, "goalId"))?;
        let def = step_def(run_plan(goal, before)?, sid)?;
        let board = board::get_board(state).await?;
        let task = list(&board, "tasks")
            .iter()
            .find(|t| t["id"] == step["taskId"]);
        if report.is_none() && task.is_some_and(|t| t["status"] != "done") {
            return Ok(());
        }
        let blocked =
            report.is_some_and(|b| b["status"] == "blocked" || !list(b, "questions").is_empty());
        let failed = report.is_some_and(|b| b["status"] == "failed");
        let summary = report.map_or_else(String::new, |b| compact(field(b, "summary"), 1000));
        let verification = if blocked || failed {
            None
        } else if let Some(t) = task {
            Some(verify::run(state, before, def, t).await)
        } else {
            None
        };
        let guard = self.mutations.lock().await;
        let mut current = self.read().await?;
        let mut run = find(&current, "runs", rid)?.clone();
        active(&run)?;
        if run["steps"][sid] != *step || run["replans"] != before["replans"] {
            return Err(conflict("RUN_CONFLICT", "步骤状态已变化"));
        }
        if let Some(body) = report {
            run["steps"][sid]["lastReport"] = json!({"at":now_iso(),"status":body["status"],"summary":summary,"evidence":compact(field(body,"evidence"),2000)});
            note(
                &mut run,
                format!("步骤「{}」汇报：{}", field(step, "title"), summary),
            );
        }
        let mut retry_plan = None;
        let title = field(step, "title");
        let tid = field(step, "taskId");
        let decision = if blocked {
            let questions = report
                .into_iter()
                .flat_map(|b| list(b, "questions"))
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("；");
            Some(decision(
                &mut run,
                sid,
                "escalation",
                format!("步骤「{title}」需要人工判断"),
                format!("{summary} {questions}"),
                default_decision_options(),
            ))
        } else if let Some(Err(error)) = &verification {
            let mut opts = default_decision_options();
            if error.body.code.as_deref() == Some("MANUAL_GATE") {
                opts.swap(0, 1);
                opts[0]["label"] = json!("验收通过");
            }
            Some(decision(
                &mut run,
                sid,
                "escalation",
                format!("步骤「{title}」需要人工验收"),
                error.to_string(),
                opts,
            ))
        } else if let Some(Ok(result)) = &verification
            && result["ok"] == true
        {
            board::set_status(state, tid, "done").await?;
            run["steps"][sid]["status"] = json!("done");
            run["steps"][sid]["verification"] = result.clone();
            run["steps"][sid]["summary"] = json!(summary);
            push_event(&mut run, "step-done", format!("步骤「{title}」验收通过"));
            None
        } else {
            let mut reason = if task.is_none() {
                "关联任务已被删除".to_owned()
            } else if !summary.is_empty() {
                summary
            } else {
                "验收失败".to_owned()
            };
            if let Some(Ok(result)) = verification {
                if let Some(check) = list(&result, "checks").iter().find(|v| v["ok"] == false) {
                    reason = format!("{} (exit={})", field(check, "command"), check["exitCode"]);
                } else if !field(&result, "error").is_empty() {
                    reason = string(&result, "error");
                }
                run["steps"][sid]["verification"] = result;
            }
            push_event(
                &mut run,
                "step-failed",
                format!("步骤「{title}」未通过：{reason}"),
            );
            let retry = step["attempts"].as_u64().unwrap_or_default()
                < run["policy"]["maxAttempts"].as_u64().unwrap_or(3);
            if retry && task.is_some() && board::set_status(state, tid, "todo").await.is_ok() {
                run["steps"][sid]["status"] = json!("pending");
                note(&mut run, format!("上次失败：{reason}"));
                None
            } else if matches!(field(&run["policy"], "autoReplan"), "propose" | "auto")
                && run["replans"].as_u64().unwrap_or(0)
                    < run["policy"]["maxReplans"].as_u64().unwrap_or(0)
                && !has_open(&current, rid)
            {
                retry_plan = Some(
                    json!({"mode":run["policy"]["autoReplan"],"reason":reason,"failedStepId":sid}),
                );
                run["steps"][sid]["status"] = json!("escalated");
                run["status"] = json!("blocked");
                None
            } else {
                Some(decision(
                    &mut run,
                    sid,
                    "escalation",
                    format!("步骤「{title}」未通过"),
                    reason,
                    default_decision_options(),
                ))
            }
        };
        if let Some(d) = decision {
            save_record(&mut current, "decisions", d);
        }
        save_record(&mut current, "runs", run);
        self.save(current).await?;
        drop(guard);
        if let Some(body) = retry_plan
            && let Err(e) = self.replan(state, rid, &body).await
        {
            let _guard = self.mutations.lock().await;
            let mut data = self.read().await?;
            let mut run = find(&data, "runs", rid)?.clone();
            if run["status"] == "blocked"
                && !has_open(&data, rid)
                && run["steps"][sid]["status"] == "escalated"
            {
                let d = make_failure_decision(&mut run, sid, &e);
                save_record(&mut data, "decisions", d);
                save_record(&mut data, "runs", run);
                self.save(data).await?;
            }
        }
        Ok(())
    }
    async fn reconcile(&self, state: &AppState, rid: &str) -> ApiResult<Value> {
        let claimed = self.reconciling.lock().unwrap().insert(rid.into());
        if !claimed {
            return self.get_run(state, rid).await;
        }
        let _pass = Pass(self, rid);
        let snapshot = self.get_run(state, rid).await?;
        if snapshot["status"] != "running" {
            return Ok(snapshot);
        }
        let board = board::get_board(state).await?;
        for step in items(&snapshot).filter(|s| s["status"] == "running") {
            if !list(&board, "tasks")
                .iter()
                .any(|t| t["id"] == step["taskId"] && t["status"] != "done")
            {
                self.finish_step(state, rid, field(step, "id"), None)
                    .await?;
            }
        }
        let guard = self.mutations.lock().await;
        let mut data = self.read().await?;
        let mut run = find(&data, "runs", rid)?.clone();
        if run["status"] != "running" || has_open(&data, rid) {
            return Ok(run);
        }
        let mut goal = find(&data, "goals", field(&run, "goalId"))?.clone();
        let plan = run_plan(&goal, &run)?;
        if items(&run).all(|s| s["status"] == "done") {
            if run["policy"]["riskTier"] == "L3" && run["integration"].is_null() {
                drop(guard);
                let board = board::get_board(state).await?;
                let integrated =
                    integration::integrate(state, &goal, &run, plan, list(&board, "tasks")).await;
                let _guard = self.mutations.lock().await;
                data = self.read().await?;
                let latest = find(&data, "runs", rid)?;
                if latest["replans"] != run["replans"] {
                    return Err(conflict("REPLAN_STALE", "集成时计划已变化"));
                }
                run = latest.clone();
                goal = find(&data, "goals", field(&run, "goalId"))?.clone();
                match integrated {
                    Ok(result) => {
                        run["integration"] = result;
                        run["integrationError"] = Value::Null;
                        push_event(&mut run, "integrated", "L3 集成完成");
                    }
                    Err(e) => {
                        if run["status"] == "cancelled" {
                            return Ok(run);
                        }
                        let mut opts = default_decision_options();
                        opts.remove(1);
                        let d = decision(
                            &mut run,
                            "",
                            "integration",
                            "L3 自动集成需要人工处理",
                            e.to_string(),
                            opts,
                        );
                        run["integrationError"] = json!({"message":e.body.error,"code":e.body.code,"details":e.body.details});
                        save_record(&mut data, "decisions", d);
                    }
                }
                if run["status"] == "running" {
                    complete(&mut run, &mut goal);
                }
                save_record(&mut data, "goals", goal);
                save_record(&mut data, "runs", run.clone());
                self.save(data).await?;
                return Ok(run);
            }
            complete(&mut run, &mut goal);
            save_record(&mut data, "goals", goal);
        } else {
            if run["policy"]["send"] == false || run["policy"]["autoDispatch"] == false {
                return Ok(run);
            }
            match dispatch(state, &goal, plan, &run).await {
                Ok(sent) if sent.is_empty() => return Ok(run),
                Ok(sent) => {
                    for sid in &sent {
                        let step = &mut run["steps"][sid];
                        step["status"] = json!("running");
                        step["attempts"] = json!(step["attempts"].as_u64().unwrap_or(0) + 1);
                        step["dispatchedAt"] = json!(now_iso());
                    }
                    push_event(
                        &mut run,
                        "dispatch",
                        format!("已派发 {} 个步骤", sent.len()),
                    );
                }
                Err(e) => {
                    if matches!(
                        e.body.code.as_deref(),
                        Some("BUDGET_EXCEEDED" | "BUDGET_INDETERMINATE")
                    ) {
                        let mut opts = default_decision_options();
                        opts.remove(1);
                        let d = decision(
                            &mut run,
                            "",
                            "budget_override",
                            "请检查工程预算",
                            e.to_string(),
                            opts,
                        );
                        save_record(&mut data, "decisions", d);
                    } else {
                        let message = compact(e.to_string(), 200);
                        if list(&run, "events").last().is_some_and(|v| {
                            v["type"] == "dispatch-deferred" && v["text"] == message
                        }) {
                            return Ok(run);
                        }
                        push_event(&mut run, "dispatch-deferred", message);
                    }
                }
            }
        }
        save_record(&mut data, "runs", run.clone());
        self.save(data).await?;
        Ok(run)
    }
    pub(super) async fn tick(&self, state: &AppState) -> ApiResult<()> {
        if !self.store.file().exists() {
            return Ok(());
        }
        let data = self.read().await?;
        for r in list(&data, "runs")
            .iter()
            .filter(|r| r["status"] == "running")
        {
            if let Err(e) = self.reconcile(state, field(r, "id")).await {
                state.log("warn", &format!("运行协调失败：{e}"));
            }
        }
        Ok(())
    }
}
fn complete(run: &mut Value, goal: &mut Value) {
    let at = now_iso();
    for record in [&mut *run, goal] {
        record["status"] = json!("completed");
        record["endedAt"] = json!(at);
        if record.get("activeRunId").is_some() {
            record["activeRunId"] = json!("");
        }
    }
    push_event(run, "run-completed", "全部步骤已完成");
}
fn make_failure_decision(run: &mut Value, sid: &str, e: &ApiError) -> Value {
    decision(
        run,
        sid,
        "escalation",
        "自动重规划失败",
        e.to_string(),
        default_decision_options(),
    )
}
fn workspace(task: &Value) -> String {
    let path = task["worktreePath"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| field(task, "projectPath"));
    crate::routes::workspaces::workspace_key(path)
}
fn prompt(goal: &Value, def: &Value, run: &Value) -> String {
    let sid = field(def, "id");
    let human = field(&run["steps"][sid], "humanNote");
    let context = context(run);
    let mut text = format!(
        "目标：{}。步骤：{}。范围：{}。限制：{}。人工决定：{human}。完成后调用 MCP report_step_result，runId={}，stepId={sid}，status=done 或 blocked，不要包含密钥。要求：{}。背景：{}。上下文：{}",
        field(goal, "title"),
        field(def, "title"),
        def["scope"],
        goal["constraints"],
        field(run, "id"),
        field(def, "prompt"),
        field(goal, "brief"),
        context
    );
    text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut size = 0;
    text.chars()
        .take_while(|c| {
            size += c.len_utf16();
            size <= 5500
        })
        .collect()
}
async fn dispatch(
    state: &AppState,
    goal: &Value,
    plan: &Value,
    run: &Value,
) -> ApiResult<Vec<String>> {
    let active = items(run).filter(|s| s["status"] == "running").count();
    let capacity = (run["policy"]["maxParallel"].as_u64().unwrap_or(2) as usize)
        .min(6)
        .saturating_sub(active);
    if capacity == 0 {
        return Ok(Vec::new());
    }
    let board = board::get_board(state).await?;
    let tasks = list(&board, "tasks");
    let mut locked = tasks
        .iter()
        .filter(|t| {
            t["workspaceReleased"] != true
                && matches!(field(t, "status"), "in_progress" | "blocked")
        })
        .map(workspace)
        .collect::<HashSet<_>>();
    let mut input = Vec::new();
    let mut sent = Vec::new();
    for step in items(run).filter(|s| {
        s["status"] == "pending"
            && list(s, "deps").iter().all(|dep| {
                dep.as_str()
                    .is_some_and(|sid| run["steps"][sid]["status"] == "done")
            })
    }) {
        let sid = field(step, "id");
        let task = tasks
            .iter()
            .find(|t| t["id"] == step["taskId"])
            .ok_or_else(|| conflict("TASK_NOT_FOUND", "关联任务已被删除"))?;
        if task["status"] == "in_progress" && task["dispatch"]["delivery"] == "written" {
            sent.push(sid.to_owned());
            continue;
        }
        if task["status"] != "todo" || !locked.insert(workspace(task)) {
            continue;
        }
        let def = step_def(plan, sid)?;
        input.push(json!({"id":step["taskId"],"prompt":prompt(goal,def,run)}));
        if input.len() >= capacity {
            break;
        }
    }
    if input.is_empty() {
        return Ok(sent);
    }
    let preview = board::dispatch(
        state,
        json!({"action":"preview","revision":board["revision"],"items":input}),
    )
    .await?;
    let mut prepared = list(&preview, "plan").to_vec();
    for p in &mut prepared {
        let item = input
            .iter()
            .find(|i| i["id"] == p["id"])
            .ok_or_else(|| conflict("TASK_CONFLICT", "预览任务已变化"))?;
        p["prompt"] = item["prompt"].clone();
    }
    if prepared.is_empty() {
        return Ok(sent);
    }
    let result = board::dispatch(
        state,
        json!({"action":"send","revision":preview["revision"],"items":prepared}),
    )
    .await?;
    for step in items(run) {
        if list(&result, "sent").contains(&step["taskId"]) {
            sent.push(string(step, "id"));
        }
    }
    Ok(sent)
}
