use super::schema::{MAX_STEP_DEPS, topological_order};
use crate::verify::assert_safe_verify_command;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

fn normalize_rel_path(value: &str) -> Option<String> {
    let text = value.replace('\\', "/").trim().to_string();
    if text.is_empty() {
        return Some(String::new());
    }
    if text.starts_with('/')
        || text.chars().nth(1) == Some(':')
        || text.split('/').any(|s| s == "..")
    {
        return None;
    }
    let trimmed = text
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string();
    if trimmed.is_empty() {
        Some(".".into())
    } else {
        Some(trimmed)
    }
}

fn paths_overlap(a: &str, b: &str) -> bool {
    if a == "." || b == "." {
        return true;
    }
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

pub(crate) fn validate_plan(
    plan: &Value,
    budget_usd: f64,
    forbidden_paths: &[String],
    auto_serialize: bool,
) -> Value {
    let empty: Vec<Value> = vec![];
    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let mut errors: Vec<Value> = vec![];
    let mut warnings: Vec<String> = vec![];

    let ids: HashSet<String> = steps
        .iter()
        .filter_map(|s| s["id"].as_str().map(str::to_string))
        .collect();
    for step in steps {
        let sid = step["id"].as_str().unwrap_or("");
        let title = step["title"].as_str().unwrap_or(sid);
        let deps = step
            .get("deps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if deps.len() > MAX_STEP_DEPS {
            errors.push(json!({"code":"DEPENDENCY_LIMIT","stepId":sid,"message":format!("步骤「{title}」依赖数量 {} 超过上限 {MAX_STEP_DEPS}", deps.len())}));
        }
        for dep in &deps {
            let Some(dep) = dep.as_str() else {
                continue;
            };
            if !ids.contains(dep) {
                errors.push(json!({"code":"MISSING_DEP","stepId":sid,"message":format!("步骤 {sid} 依赖不存在的步骤 {dep}")}));
            }
            if dep == sid {
                errors.push(json!({"code":"SELF_DEP","stepId":sid,"message":format!("步骤 {sid} 不能依赖自身")}));
            }
        }
    }

    let Some(order) = topological_order(steps) else {
        errors.push(json!({"code":"CYCLE","message":"计划依赖存在循环"}));
        return json!({"ok":false,"errors":errors,"warnings":warnings,"order":[],"plan":plan});
    };

    let step_by_id: HashMap<String, Value> = steps
        .iter()
        .map(|s| (s["id"].as_str().unwrap_or("").to_string(), s.clone()))
        .collect();
    let mut ancestors: HashMap<String, HashSet<String>> = HashMap::new();
    let mut descendants: HashMap<String, HashSet<String>> = HashMap::new();
    for step in steps {
        let id = step["id"].as_str().unwrap_or("").to_string();
        ancestors.insert(id.clone(), HashSet::new());
        descendants.insert(id, HashSet::new());
    }
    for id in &order {
        let Some(step) = step_by_id.get(id) else {
            continue;
        };
        let deps = step
            .get("deps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut anc = ancestors.get(id).cloned().unwrap_or_default();
        for dep in deps.iter().filter_map(Value::as_str) {
            anc.insert(dep.to_string());
            if let Some(up) = ancestors.get(dep) {
                for u in up {
                    anc.insert(u.clone());
                }
            }
        }
        ancestors.insert(id.clone(), anc);
    }
    for id in order.iter().rev() {
        let Some(step) = step_by_id.get(id) else {
            continue;
        };
        let deps = step
            .get("deps")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for dep in deps.iter().filter_map(Value::as_str) {
            let mut desc = descendants.get(dep).cloned().unwrap_or_default();
            desc.insert(id.clone());
            if let Some(down) = descendants.get(id) {
                for d in down {
                    desc.insert(d.clone());
                }
            }
            descendants.insert(dep.to_string(), desc);
        }
    }

    let mut extra_deps: Vec<(String, String)> = vec![]; // (stepId, dep)
    let mut scope_lists: HashMap<String, Vec<String>> = HashMap::new();
    let forbidden_norm: Vec<String> = forbidden_paths
        .iter()
        .filter_map(|p| normalize_rel_path(p))
        .filter(|p| !p.is_empty())
        .collect();
    for step in steps {
        let sid = step["id"].as_str().unwrap_or("").to_string();
        let title = step["title"].as_str().unwrap_or(&sid).to_string();
        let acceptance = step.get("acceptance").cloned().unwrap_or_else(|| json!({}));
        let commands = acceptance
            .get("commands")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let manual_gate = acceptance
            .get("manualGate")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if commands.is_empty() && !manual_gate {
            errors.push(json!({"code":"NO_ACCEPTANCE","stepId":sid,"message":format!("步骤「{title}」缺少验收命令，且未标记 manualGate")}));
        }
        for cmd in commands.iter().filter_map(Value::as_str) {
            if let Err(e) = assert_safe_verify_command(cmd) {
                errors.push(json!({"code":"UNSAFE_COMMAND","stepId":sid,"message":format!("验收命令不安全：{}", e.body.error)}));
            }
        }
        let mut clean_paths: Vec<String> = vec![];
        let paths = step
            .pointer("/scope/paths")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if paths.is_empty() {
            warnings.push(format!(
                "步骤「{title}」未限制修改范围（scope.paths 为空），默认整个工程"
            ));
            clean_paths.push(".".into());
            for forbidden in &forbidden_norm {
                if paths_overlap(".", forbidden) {
                    errors.push(json!({"code":"FORBIDDEN_PATH","stepId":sid,"message":format!("步骤「{title}」默认整个工程，命中禁止修改的范围 {forbidden}")}));
                }
            }
        } else {
            for raw in paths.iter().filter_map(Value::as_str) {
                match normalize_rel_path(raw) {
                    None => errors.push(json!({"code":"INVALID_PATH","stepId":sid,"message":format!("路径必须为工程内相对路径：{raw}")})),
                    Some(p) => {
                        for forbidden in &forbidden_norm {
                            if paths_overlap(&p, forbidden) {
                                errors.push(json!({"code":"FORBIDDEN_PATH","stepId":sid,"message":format!("路径 {p} 命中目标禁止修改的范围 {forbidden}")}));
                            }
                        }
                        clean_paths.push(p);
                    }
                }
            }
        }
        scope_lists.insert(sid, clean_paths);
    }

    let ordered_steps: Vec<Value> = order
        .iter()
        .filter_map(|id| step_by_id.get(id).cloned())
        .collect();
    let add_serialization = |a: &str,
                             b: &str,
                             ancestors: &mut HashMap<String, HashSet<String>>,
                             descendants: &mut HashMap<String, HashSet<String>>,
                             extra: &mut Vec<(String, String)>| {
        extra.push((b.to_string(), a.to_string()));
        let mut gained = ancestors.get(a).cloned().unwrap_or_default();
        gained.insert(a.to_string());
        let mut propagated = descendants.get(b).cloned().unwrap_or_default();
        propagated.insert(b.to_string());
        for id in &propagated {
            let set = ancestors.entry(id.clone()).or_default();
            for up in &gained {
                set.insert(up.clone());
            }
        }
        for up in &gained {
            let set = descendants.entry(up.clone()).or_default();
            for down in &propagated {
                set.insert(down.clone());
            }
        }
    };
    for j in 1..ordered_steps.len() {
        let b = ordered_steps[j]["id"].as_str().unwrap_or("");
        let b_paths = scope_lists.get(b).cloned().unwrap_or_default();
        for earlier in ordered_steps[..j].iter().rev() {
            let a = earlier["id"].as_str().unwrap_or("");
            if ancestors.get(a).is_some_and(|s| s.contains(b))
                || ancestors.get(b).is_some_and(|s| s.contains(a))
            {
                continue;
            }
            let a_paths = scope_lists.get(a).cloned().unwrap_or_default();
            let overlap = a_paths
                .iter()
                .any(|pa| b_paths.iter().any(|pb| paths_overlap(pa, pb)));
            if !overlap {
                continue;
            }
            if auto_serialize {
                add_serialization(a, b, &mut ancestors, &mut descendants, &mut extra_deps);
            } else {
                let at = earlier["title"].as_str().unwrap_or(a);
                let bt = ordered_steps[j]["title"].as_str().unwrap_or(b);
                errors.push(json!({"code":"PARALLEL_SCOPE_CONFLICT","message":format!("可并行步骤「{at}」与「{bt}」修改范围重叠")}));
            }
        }
    }

    let mut result_plan = plan.clone();
    if !extra_deps.is_empty() {
        let mut additions: HashMap<String, Vec<String>> = HashMap::new();
        for (step_id, dep) in &extra_deps {
            additions
                .entry(step_id.clone())
                .or_default()
                .push(dep.clone());
        }
        if let Some(arr) = result_plan.get_mut("steps").and_then(Value::as_array_mut) {
            for step in arr.iter_mut() {
                let sid = step["id"].as_str().unwrap_or("").to_string();
                if let Some(adds) = additions.get(&sid) {
                    let mut deps = step
                        .get("deps")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>();
                    for dep in adds {
                        if !deps.iter().any(|d| d == dep) {
                            deps.push(dep.clone());
                        }
                    }
                    step["deps"] = json!(deps);
                }
            }
        }
        for step in result_plan
            .get("steps")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let sid = step["id"].as_str().unwrap_or("");
            let title = step["title"].as_str().unwrap_or(sid);
            let dep_n = step
                .get("deps")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            if dep_n > MAX_STEP_DEPS {
                errors.push(json!({"code":"DEPENDENCY_LIMIT","stepId":sid,"message":format!("自动串行化后步骤「{title}」依赖数量 {dep_n} 超过上限 {MAX_STEP_DEPS}")}));
            }
        }
        warnings.push(format!(
            "已自动串行化 {} 组修改范围重叠的并行步骤",
            extra_deps.len()
        ));
    }

    let estimate: f64 = result_plan
        .get("steps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|s| s.get("estimateUsd").and_then(Value::as_f64).unwrap_or(0.0))
        .sum();
    if budget_usd > 0.0 && estimate * 1.5 > budget_usd {
        errors.push(json!({"code":"PLAN_BUDGET_EXCEEDED","message":format!("计划预估 ${estimate:.2}（×1.5 余量后超过预算 ${budget_usd:.2}）")}));
    }

    let final_order = topological_order(
        result_plan
            .get("steps")
            .and_then(Value::as_array)
            .map(|v| v.as_slice())
            .unwrap_or(&[]),
    )
    .unwrap_or(order);
    json!({
        "ok": errors.is_empty(),
        "errors": errors,
        "warnings": warnings,
        "order": final_order,
        "estimateUsd": (estimate * 1000.0).round() / 1000.0,
        "plan": result_plan,
    })
}
