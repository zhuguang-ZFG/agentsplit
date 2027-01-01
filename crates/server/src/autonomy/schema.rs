use crate::ApiError;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_STEP_DEPS: usize = 30;
const RISKS: &[&str] = &["low", "medium", "high"];
const REVIEWS: &[&str] = &["none", "independent"];
const ISOLATIONS: &[&str] = &["shared", "worktree"];

fn err(code: &str, message: impl Into<String>, status: u16) -> ApiError {
    ApiError::new(status, code, message)
}

fn schema_err(message: impl Into<String>) -> ApiError {
    err("PLAN_SCHEMA", message, 400)
}

fn single_line(text: &str, max: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max)
        .collect()
}

fn string_list(
    value: Option<&Value>,
    max_items: usize,
    max_item_len: usize,
    field: &str,
) -> Result<Vec<String>, ApiError> {
    let Some(value) = value else {
        return Ok(vec![]);
    };
    if value.is_null() {
        return Ok(vec![]);
    }
    let arr = value
        .as_array()
        .ok_or_else(|| schema_err(format!("{field} 必须是数组")))?;
    if arr.len() > max_items {
        return Err(schema_err(format!(
            "数组长度超出限制（最多 {max_items} 项）"
        )));
    }
    let mut out = Vec::new();
    for item in arr {
        let s = match item {
            Value::String(s) => s.trim().to_string(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        let clipped: String = s.chars().take(max_item_len).collect();
        if !clipped.is_empty() {
            out.push(clipped);
        }
    }
    Ok(out)
}

fn normalize_id(value: Option<&Value>, index: usize) -> String {
    let raw = value.and_then(Value::as_str).unwrap_or("").trim();
    if !raw.is_empty()
        && raw.len() <= 60
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
    {
        return raw.to_string();
    }
    format!("s{}", index + 1)
}

pub(crate) fn normalize_step(input: &Value, index: usize) -> Result<Value, ApiError> {
    let obj = input
        .as_object()
        .ok_or_else(|| schema_err(format!("第 {} 个步骤格式无效", index + 1)))?;
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(300)
        .collect::<String>();
    if title.is_empty() {
        return Err(schema_err(format!("第 {} 个步骤缺少标题", index + 1)));
    }
    let spec = obj
        .get("spec")
        .or_else(|| obj.get("description"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(6000)
        .collect::<String>();
    let acceptance_input = obj
        .get("acceptance")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let commands = if let Some(arr) = obj.get("acceptance").and_then(Value::as_array) {
        // Array form.
        let mut out = Vec::new();
        if arr.len() > 8 {
            return Err(schema_err("数组长度超出限制（最多 8 项）".to_string()));
        }
        for item in arr {
            let s = item
                .as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(300)
                .collect::<String>();
            if !s.is_empty() {
                out.push(s);
            }
        }
        out
    } else {
        string_list(acceptance_input.get("commands"), 8, 300, "commands")?
    };
    let manual_gate = acceptance_input
        .get("manualGate")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || obj
            .get("manualGate")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let spec_for_prompt = if spec.is_empty() {
        title.clone()
    } else {
        spec.clone()
    };
    let prompt_default = if commands.is_empty() {
        format!("{}。要求：{}", title, spec_for_prompt)
    } else {
        format!(
            "{}。要求：{}验收命令：{}",
            title,
            spec_for_prompt,
            commands.join(" && ")
        )
    };
    let prompt = single_line(
        obj.get("prompt")
            .and_then(Value::as_str)
            .unwrap_or(&prompt_default),
        5500,
    );
    let deps = {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for dep in string_list(obj.get("deps"), MAX_STEP_DEPS, 60, "deps")? {
            if seen.insert(dep.clone()) {
                out.push(dep);
            }
        }
        out
    };
    let scope = obj.get("scope").and_then(Value::as_object);
    let scope_paths = string_list(scope.and_then(|s| s.get("paths")), 50, 300, "scope.paths")?;
    let scope_forbidden = string_list(
        scope.and_then(|s| s.get("forbidden")),
        50,
        300,
        "scope.forbidden",
    )?;
    let risk = obj.get("risk").and_then(Value::as_str).unwrap_or("low");
    let review = acceptance_input
        .get("review")
        .and_then(Value::as_str)
        .unwrap_or("none");
    let isolation = obj
        .get("isolation")
        .and_then(Value::as_str)
        .unwrap_or("shared");
    let remote_source = obj
        .get("remoteSource")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let estimate_usd = obj
        .get("estimateUsd")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .max(0.0);

    Ok(json!({
        "id": normalize_id(obj.get("id"), index),
        "title": title,
        "spec": if spec.is_empty() { obj.get("title").and_then(Value::as_str).unwrap_or("").trim() } else { &spec },
        "prompt": prompt,
        "deps": deps,
        "scope": { "paths": scope_paths, "forbidden": scope_forbidden },
        "acceptance": {
            "commands": commands,
            "review": if REVIEWS.contains(&review) { review } else { "none" },
            "manualGate": manual_gate,
        },
        "isolation": if ISOLATIONS.contains(&isolation) { isolation } else { "shared" },
        "risk": if RISKS.contains(&risk) { risk } else { "low" },
        "estimateUsd": estimate_usd,
        "preferredAgent": obj.get("preferredAgent").and_then(Value::as_str).unwrap_or("").trim().chars().take(100).collect::<String>(),
        "branch": obj.get("branch").and_then(Value::as_str).unwrap_or("").trim().chars().take(200).collect::<String>(),
        "remoteRole": obj.get("remoteRole").or_else(|| obj.get("remote_role")).and_then(Value::as_str).unwrap_or("").trim().chars().take(40).collect::<String>(),
        "remoteWorkspaceId": obj.get("remoteWorkspaceId").or_else(|| obj.get("remote_workspace_id")).and_then(Value::as_str).unwrap_or("").trim().chars().take(80).collect::<String>(),
        "remotePath": obj.get("remotePath").or_else(|| obj.get("remote_path")).and_then(Value::as_str).unwrap_or("").trim().chars().take(1024).collect::<String>(),
        "remoteSource": if ["auto","git","worktree"].contains(&remote_source) { remote_source } else { "auto" },
    }))
}

pub(crate) fn normalize_plan(raw: &Value) -> Result<Value, ApiError> {
    let source = if raw.is_array() {
        json!({"steps": raw})
    } else {
        raw.clone()
    };
    let steps = source
        .get("steps")
        .and_then(Value::as_array)
        .ok_or_else(|| schema_err("计划必须包含 steps 数组"))?;
    if steps.is_empty() || steps.len() > 40 {
        return Err(schema_err("计划步骤数量须在 1–40 之间"));
    }
    let mut normalized = Vec::with_capacity(steps.len());
    let mut ids = HashSet::new();
    for (i, step) in steps.iter().enumerate() {
        let step = normalize_step(step, i)?;
        let id = step["id"].as_str().unwrap_or("").to_string();
        if !ids.insert(id.clone()) {
            return Err(schema_err(format!("步骤 ID 重复：{id}")));
        }
        normalized.push(step);
    }
    let open_questions = source
        .get("openQuestions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str()
                        .map(|s| s.trim().chars().take(500).collect::<String>())
                })
                .filter(|s| !s.is_empty())
                .take(20)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(json!({"steps": normalized, "openQuestions": open_questions}))
}

pub(crate) fn topological_order(steps: &[Value]) -> Option<Vec<String>> {
    let mut by_id: HashSet<String> = HashSet::new();
    for step in steps {
        by_id.insert(step["id"].as_str().unwrap_or("").to_string());
    }
    let mut indegree: HashMap<String, usize> = HashMap::new();
    let mut dependents: HashMap<String, Vec<String>> = HashMap::new();
    for step in steps {
        let id = step["id"].as_str().unwrap_or("").to_string();
        indegree.insert(id.clone(), 0);
        dependents.entry(id).or_default();
    }
    for step in steps {
        let id = step["id"].as_str().unwrap_or("").to_string();
        let mut seen = HashSet::new();
        for dep in step
            .get("deps")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !seen.insert(dep.to_string()) || !by_id.contains(dep) {
                continue;
            }
            *indegree.get_mut(&id).unwrap() += 1;
            dependents
                .entry(dep.to_string())
                .or_default()
                .push(id.clone());
        }
    }
    let mut queue: Vec<String> = Vec::new();
    for step in steps {
        let id = step["id"].as_str().unwrap_or("").to_string();
        if indegree.get(&id).copied().unwrap_or(0) == 0 {
            queue.push(id);
        }
    }
    let mut order = Vec::new();
    let mut head = 0;
    while head < queue.len() {
        let id = queue[head].clone();
        head += 1;
        order.push(id.clone());
        for dep in dependents.get(&id).cloned().unwrap_or_default() {
            if let Some(v) = indegree.get_mut(&dep) {
                *v -= 1;
                if *v == 0 {
                    queue.push(dep);
                }
            }
        }
    }
    if order.len() == steps.len() {
        Some(order)
    } else {
        None
    }
}
