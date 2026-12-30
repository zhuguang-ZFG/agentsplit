//! Model policy, adaptive routing, and agent collaboration routes.
use super::{Output, Query, ok};
use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use axum::http::Method;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

const ROLES: &[&str] = &["planner", "executor", "reviewer", "summarizer"];
const MAX_OUTCOMES: usize = 500;

fn valid_model_id(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() > 200 {
        return false;
    }
    bytes.iter().all(|b| matches!(b, b'A'..=b'Z'|b'a'..=b'z'|b'0'..=b'9'|b'_'|b'.'|b'@'|b'+'|b':'|b'/'|b'['|b']'|b'-'))
}

fn valid_provider_id(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() > 61 {
        return false;
    }
    let first = bytes[0];
    if !matches!(first, b'A'..=b'Z'|b'a'..=b'z'|b'0'..=b'9') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| matches!(b, b'A'..=b'Z'|b'a'..=b'z'|b'0'..=b'9'|b'.'|b'_'|b'-'))
}

fn valid_profile_name(text: &str) -> bool {
    if text.is_empty() || text.chars().count() > 60 {
        return false;
    }
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if matches!(first, '-' | '/' | '\\' | '\r' | '\n') {
        return false;
    }
    !text.chars().any(|c| matches!(c, '/' | '\\' | '\r' | '\n'))
}

fn role_defaults(role: &str) -> Value {
    json!({"model":"", "provider":"", "profile":"", "differentFamily": role == "reviewer"})
}

fn default_policy() -> Value {
    let mut roles = Map::new();
    for role in ROLES {
        roles.insert((*role).to_string(), role_defaults(role));
    }
    json!({"enabled": true, "roles": Value::Object(roles), "fallback": {"enabled": true, "roles": ["planner","reviewer"]}})
}

fn clean_model(value: Option<&Value>) -> ApiResult<String> {
    let text = value
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Ok(String::new());
    }
    if !valid_model_id(&text) {
        return Err(ApiError::new(
            400,
            "INVALID_MODEL",
            format!(
                "模型 ID 不合法：{}",
                text.chars().take(80).collect::<String>()
            ),
        ));
    }
    Ok(text)
}
fn clean_provider(value: Option<&Value>) -> ApiResult<String> {
    let text = value
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Ok(String::new());
    }
    if !valid_provider_id(&text) {
        return Err(ApiError::new(400, "INVALID_PROVIDER", "Provider ID 不合法"));
    }
    Ok(text)
}
fn clean_profile(value: Option<&Value>) -> ApiResult<String> {
    let text = value
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Ok(String::new());
    }
    if !valid_profile_name(&text) {
        return Err(ApiError::new(400, "INVALID_PROFILE", "Profile 名称不合法"));
    }
    Ok(text)
}

fn normalize_role(raw: Option<&Value>, role: &str) -> ApiResult<Value> {
    let base = role_defaults(role);
    let Some(obj) = raw.and_then(Value::as_object) else {
        return Ok(base);
    };
    let model = clean_model(obj.get("model"))?;
    let provider = clean_provider(obj.get("provider"))?;
    let profile = clean_profile(obj.get("profile"))?;
    let different_family = if role == "reviewer" {
        obj.get("differentFamily")
            .map(|v| v.as_bool().unwrap_or(true))
            .unwrap_or(true)
    } else {
        false
    };
    Ok(
        json!({"model": model, "provider": provider, "profile": profile, "differentFamily": different_family}),
    )
}

fn normalize_policy(raw: &Value) -> Result<Value, StoreError> {
    let base = default_policy();
    let obj = raw
        .as_object()
        .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型策略文件结构不合法"))?;
    let roles_obj = obj
        .get("roles")
        .and_then(Value::as_object)
        .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型策略文件结构不合法"))?;
    let fallback_obj = obj
        .get("fallback")
        .and_then(Value::as_object)
        .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型策略文件结构不合法"))?;
    let mut roles = Map::new();
    for role in ROLES {
        let normalized = normalize_role(roles_obj.get(*role), role)
            .map_err(|e| StoreError::new("STORE_CORRUPT", 500, e.to_string()))?;
        roles.insert((*role).to_string(), normalized);
    }
    let enabled = obj
        .get("enabled")
        .map(|v| v.as_bool().unwrap_or(true))
        .unwrap_or(true);
    let fallback_enabled = fallback_obj
        .get("enabled")
        .map(|v| v.as_bool().unwrap_or(true))
        .unwrap_or(true);
    let fallback_roles = fallback_obj
        .get("roles")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|r| ROLES.contains(r))
                .take(ROLES.len())
                .map(|s| Value::String(s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| {
            base["fallback"]["roles"]
                .as_array()
                .cloned()
                .unwrap_or_default()
        });
    let mut out = Map::new();
    if let Some(v) = obj.get("version") {
        out.insert("version".into(), v.clone());
    }
    out.insert("enabled".into(), Value::Bool(enabled));
    out.insert("roles".into(), Value::Object(roles));
    out.insert(
        "fallback".into(),
        json!({"enabled": fallback_enabled, "roles": fallback_roles}),
    );
    Ok(Value::Object(out))
}

fn policy_store(state: &AppState) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("agents").join("model-policy.json"),
        default_policy(),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|raw| normalize_policy(&raw)));
    Ok(JsonStore::new(spec)?)
}

fn outcomes_store(state: &AppState) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("agents").join("model-outcomes.json"),
        json!({"version":1,"outcomes":[]}),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|mut raw| {
        let obj = raw
            .as_object()
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型结果文件结构不合法"))?;
        let outcomes = obj
            .get("outcomes")
            .and_then(Value::as_array)
            .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型结果文件结构不合法"))?;
        let filtered: Vec<Value> = outcomes
            .iter()
            .filter(|item| item.get("model").and_then(Value::as_str).is_some())
            .cloned()
            .collect();
        let start = filtered.len().saturating_sub(MAX_OUTCOMES);
        raw["version"] = json!(1);
        raw["outcomes"] = Value::Array(filtered[start..].to_vec());
        Ok(raw)
    }));
    Ok(JsonStore::new(spec)?)
}
fn random_hex(nbytes: usize) -> String {
    // uuid v4 gives 16 random-ish bytes; combine two for more.
    let a = uuid::Uuid::new_v4();
    let b = uuid::Uuid::new_v4();
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(a.as_bytes());
    bytes[16..].copy_from_slice(b.as_bytes());
    bytes[..nbytes].iter().map(|b| format!("{b:02x}")).collect()
}

fn family_of(model: &str) -> String {
    let text = model.trim().to_lowercase();
    if text.is_empty() {
        return "unknown".to_string();
    }
    let tokens: &[(&str, &str)] = &[
        ("claude", "anthropic"),
        ("opus", "anthropic"),
        ("sonnet", "anthropic"),
        ("haiku", "anthropic"),
        ("gpt", "openai"),
        ("o1", "openai"),
        ("o3", "openai"),
        ("o4", "openai"),
        ("codex", "openai"),
        ("gemini", "google"),
        ("gemma", "google"),
        ("palm", "google"),
        ("qwen", "alibaba"),
        ("kimi", "moonshot"),
        ("deepseek", "deepseek"),
        ("glm", "zhipu"),
        ("llama", "meta"),
        ("mistral", "mistral"),
        ("mixtral", "mistral"),
        ("grok", "xai"),
        ("command", "cohere"),
        ("phi", "microsoft"),
    ];
    if let Some(slash) = text.find('/')
        && slash > 0
    {
        let prefix = &text[..slash];
        for (token, family) in tokens {
            if prefix.contains(token) {
                return (*family).to_string();
            }
        }
        if valid_provider_id(prefix) {
            return prefix.to_string();
        }
    }
    for (token, family) in tokens {
        if text.contains(token) {
            return (*family).to_string();
        }
    }
    "unknown".to_string()
}

fn model_launch_args(adapter_id: Option<&str>, model: &str) -> Vec<String> {
    let id = model.trim();
    if id.is_empty() {
        return Vec::new();
    }
    let flag = match adapter_id.unwrap_or("") {
        "claude" => "--model",
        "codex" => "-m",
        "omp" => "--model",
        _ => return Vec::new(),
    };
    vec![flag.to_string(), id.to_string()]
}

fn model_env_for(adapter_id: Option<&str>, model: &str) -> Value {
    let id = model.trim();
    if id.is_empty() {
        return json!({});
    }
    let key = match adapter_id.unwrap_or("") {
        "opencode" => "OPENCODE_MODEL",
        "embit" => "EMBIT_MODEL",
        _ => return json!({}),
    };
    json!({ key: id })
}

#[derive(Clone)]
struct ProviderRecord {
    id: String,
    name: String,
    models: Vec<String>,
}

fn resolve_magpie_config_dir(home: &Path, xdg: Option<&str>) -> PathBuf {
    if let Some(xdg) = xdg {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("magpie");
        }
    }
    home.join(".config").join("magpie")
}

fn read_magpie_providers_file(config_dir: &Path) -> (Vec<ProviderRecord>, Option<String>, PathBuf) {
    let file = config_dir.join("providers.json");
    let raw = match std::fs::read_to_string(&file) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (Vec::new(), None, file),
        Err(e) => {
            return (
                Vec::new(),
                Some(format!("无法读取 Magpie providers.json：{e}")),
                file,
            );
        }
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            return (
                Vec::new(),
                Some(format!("无法读取 Magpie providers.json：{e}")),
                file,
            );
        }
    };
    let records = parsed
        .get("providers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut providers = Vec::new();
    for item in records {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .to_string();
        let models = obj
            .get("models")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        providers.push(ProviderRecord { id, name, models });
    }
    (providers, None, file)
}

fn list_magpie_providers(state: &AppState) -> (Vec<ProviderRecord>, Option<String>, PathBuf) {
    if let Some(dir) = &state.config.magpie_config_dir {
        return read_magpie_providers_file(dir);
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let xdg = std::env::var("XDG_CONFIG_HOME").ok();
    let dir = resolve_magpie_config_dir(&home, xdg.as_deref());
    read_magpie_providers_file(&dir)
}

fn infer_provider(model: &str, providers: &[ProviderRecord]) -> String {
    let text = model;
    if let Some(slash) = text.find('/')
        && slash > 0
    {
        return text[..slash].to_string();
    }
    for provider in providers {
        if provider.models.iter().any(|m| m == text) {
            return provider.id.clone();
        }
    }
    String::new()
}
#[derive(Clone)]
struct Candidate {
    model: String,
    provider: String,
    source: String,
}

fn candidate_list(policy_role: &Value, providers: &[ProviderRecord]) -> Vec<Candidate> {
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut push = |model: &str, provider: String, source: &str| {
        let id = model.trim().to_string();
        if id.is_empty() {
            return;
        }
        if candidates.iter().any(|c| c.model == id) {
            return;
        }
        candidates.push(Candidate {
            model: id,
            provider,
            source: source.to_string(),
        });
    };
    let role_model = policy_role
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("");
    let role_provider = policy_role
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !role_model.is_empty() {
        let provider = if role_provider.is_empty() {
            infer_provider(role_model, providers)
        } else {
            role_provider.to_string()
        };
        push(role_model, provider, "policy");
    }
    let scoped: Vec<&ProviderRecord> = if !role_provider.is_empty() {
        providers.iter().filter(|p| p.id == role_provider).collect()
    } else {
        providers.iter().collect()
    };
    for provider in scoped {
        for model in &provider.models {
            push(model, provider.id.clone(), "provider");
        }
    }
    candidates
}

fn router_status_payload(
    policy: &Value,
    providers: &[ProviderRecord],
    provider_error: Option<&str>,
) -> Value {
    let mapped: Vec<Value> = providers
        .iter()
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "modelCount": p.models.len(),
                "models": p.models.iter().take(40).cloned().collect::<Vec<_>>(),
            })
        })
        .collect();
    json!({
        "policy": policy,
        "providers": mapped,
        "providerError": provider_error.map(|value| Value::String(value.to_string())).unwrap_or(Value::Null),
        "supportedAdapters": ["claude","codex","omp"],
        "envAdapters": ["opencode","embit"],
    })
}

fn role_model_result(
    policy: &Value,
    providers: &[ProviderRecord],
    role: &str,
    adapter_id: Option<&str>,
    executor_model: &str,
) -> Value {
    let clean_role = if ROLES.contains(&role) {
        role
    } else {
        "executor"
    };
    let role_policy = policy
        .get("roles")
        .and_then(|r| r.get(clean_role))
        .cloned()
        .unwrap_or_else(|| role_defaults(clean_role));
    let enabled = policy
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let profile = role_policy
        .get("profile")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let different_family = role_policy
        .get("differentFamily")
        .and_then(Value::as_bool)
        .unwrap_or(clean_role == "reviewer");
    if !enabled {
        return json!({
            "enabled": false,
            "role": clean_role,
            "adapterId": adapter_id.map(|value| Value::String(value.to_string())).unwrap_or(Value::Null),
            "model": Value::Null,
            "provider": Value::Null,
            "family": Value::Null,
            "supported": false,
            "args": [],
            "env": {},
            "candidates": [],
            "warnings": ["model-policy-disabled"],
            "differentFamily": false,
            "profile": profile,
        });
    }
    let mut candidates = candidate_list(&role_policy, providers);
    let mut warnings: Vec<String> = Vec::new();
    let executor_family =
        if clean_role == "reviewer" && different_family && !executor_model.trim().is_empty() {
            family_of(executor_model)
        } else {
            String::new()
        };
    if !executor_family.is_empty() {
        let filtered: Vec<Candidate> = candidates
            .iter()
            .filter(|c| {
                let fam = family_of(&c.model);
                fam == "unknown" || fam != executor_family
            })
            .cloned()
            .collect();
        if !filtered.is_empty() {
            candidates = filtered;
        } else if !candidates.is_empty() {
            warnings.push(format!(
                "没有与执行模型（{} / {}）不同家族的候选，退回同家族模型",
                executor_model, executor_family
            ));
        } else {
            warnings.push("没有可用的评审模型候选".to_string());
        }
    }
    let chosen = candidates.first().cloned();
    let args = model_launch_args(
        adapter_id,
        chosen.as_ref().map(|c| c.model.as_str()).unwrap_or(""),
    );
    let env_overrides = model_env_for(
        adapter_id,
        chosen.as_ref().map(|c| c.model.as_str()).unwrap_or(""),
    );
    let supported = !args.is_empty()
        || env_overrides
            .as_object()
            .map(|o| !o.is_empty())
            .unwrap_or(false);
    let candidates_json: Vec<Value> = candidates
        .iter()
        .take(20)
        .map(|c| json!({"model": c.model, "provider": c.provider, "source": c.source}))
        .collect();
    let mut out = Map::new();
    out.insert("enabled".into(), Value::Bool(true));
    out.insert("role".into(), Value::String(clean_role.to_string()));
    out.insert(
        "adapterId".into(),
        adapter_id
            .map(|s| Value::String(s.to_string()))
            .unwrap_or(Value::Null),
    );
    out.insert(
        "model".into(),
        chosen
            .as_ref()
            .map(|c| Value::String(c.model.clone()))
            .unwrap_or(Value::Null),
    );
    out.insert(
        "provider".into(),
        chosen
            .as_ref()
            .map(|c| Value::String(c.provider.clone()))
            .unwrap_or(Value::Null),
    );
    out.insert(
        "family".into(),
        chosen
            .as_ref()
            .map(|c| Value::String(family_of(&c.model)))
            .unwrap_or(Value::Null),
    );
    out.insert(
        "source".into(),
        Value::String(
            chosen
                .as_ref()
                .map(|c| c.source.clone())
                .unwrap_or_else(|| "none".to_string()),
        ),
    );
    out.insert("supported".into(), Value::Bool(supported));
    out.insert(
        "args".into(),
        Value::Array(args.into_iter().map(Value::String).collect()),
    );
    out.insert("env".into(), env_overrides);
    out.insert("profile".into(), Value::String(profile));
    out.insert("differentFamily".into(), Value::Bool(different_family));
    out.insert(
        "executorFamily".into(),
        if executor_family.is_empty() {
            Value::Null
        } else {
            Value::String(executor_family)
        },
    );
    out.insert("candidates".into(), Value::Array(candidates_json));
    out.insert(
        "warnings".into(),
        Value::Array(warnings.into_iter().map(Value::String).collect()),
    );
    Value::Object(out)
}
fn outcome_stats(outcomes: &[Value]) -> std::collections::HashMap<String, (u32, u32, u64)> {
    let mut stats = std::collections::HashMap::new();
    for item in outcomes {
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        let task_type = item.get("taskType").and_then(Value::as_str).unwrap_or("");
        let model = item.get("model").and_then(Value::as_str).unwrap_or("");
        let key = format!("{role}\0{task_type}\0{model}");
        let entry = stats.entry(key).or_insert((0u32, 0u32, 0u64));
        entry.0 += 1;
        if item.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            entry.1 += 1;
        }
        entry.2 += item.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
    }
    stats
}

#[allow(clippy::too_many_arguments)]
async fn route_adaptive(
    state: &AppState,
    role: &str,
    adapter_id: Option<&str>,
    executor_model: &str,
    task_type: &str,
    escalate: bool,
    difficulty: &str,
    exclude_models: &[String],
) -> ApiResult<Value> {
    let clean_role = if ROLES.contains(&role) {
        role
    } else {
        "executor"
    };
    let (providers, _provider_error, _file) = list_magpie_providers(state);
    let policy = {
        let store = policy_store(state)?;
        tokio::task::spawn_blocking(move || store.read()).await??
    };
    let base = role_model_result(&policy, &providers, clean_role, adapter_id, executor_model);
    if base.get("enabled").and_then(Value::as_bool) != Some(true) {
        let mut out = base.as_object().cloned().unwrap_or_default();
        out.insert(
            "adaptive".into(),
            json!({"enabled": false, "reason": "policy-disabled"}),
        );
        return Ok(Value::Object(out));
    }
    let outcomes = {
        let store = outcomes_store(state)?;
        let data = tokio::task::spawn_blocking(move || store.read()).await??;
        data.get("outcomes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let stats = outcome_stats(&outcomes);
    let excluded: HashSet<String> = exclude_models.iter().cloned().collect();
    let base_candidates = base
        .get("candidates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut candidates: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (index, candidate) in base_candidates.iter().enumerate() {
        let model = candidate
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if model.is_empty() || seen.contains(&model) || excluded.contains(&model) {
            continue;
        }
        seen.insert(model.clone());
        let stat_key = format!("{clean_role}\0{task_type}\0{model}");
        let (attempts, ok_count, total_ms) = stats.get(&stat_key).copied().unwrap_or((0, 0, 0));
        let success_rate = if attempts > 0 {
            ok_count as f64 / attempts as f64
        } else {
            0.5
        };
        let avg_ms = if attempts > 0 {
            total_ms as f64 / attempts as f64
        } else {
            0.0
        };
        let mut score = (100.0 - (index as f64) * 12.0).max(0.0) + success_rate * 50.0;
        if attempts >= 2 {
            score += (success_rate - 0.5) * 30.0;
        }
        if avg_ms > 120000.0 {
            score -= 10.0;
        }
        if escalate && index == 0 && base_candidates.len() > 1 {
            score -= 40.0;
        }
        if difficulty == "high" && index > 0 {
            score += 8.0;
        }
        let mut obj = candidate.as_object().cloned().unwrap_or_default();
        obj.insert("family".into(), Value::String(family_of(&model)));
        obj.insert("attempts".into(), json!(attempts));
        obj.insert("policyRank".into(), json!(index));
        obj.insert(
            "successRate".into(),
            if attempts > 0 {
                Value::Number(
                    serde_json::Number::from_f64(((success_rate * 1000.0).round()) / 10.0)
                        .unwrap_or_else(|| json!(0).as_number().unwrap().clone()),
                )
            } else {
                Value::Null
            },
        );
        obj.insert(
            "avgMs".into(),
            if attempts > 0 {
                json!(avg_ms.round() as i64)
            } else {
                Value::Null
            },
        );
        obj.insert(
            "score".into(),
            Value::Number(
                serde_json::Number::from_f64((score * 10.0).round() / 10.0)
                    .unwrap_or_else(|| json!(0).as_number().unwrap().clone()),
            ),
        );
        candidates.push(Value::Object(obj));
    }
    candidates.sort_by(|a, b| {
        let sa = a.get("score").and_then(Value::as_f64).unwrap_or(0.0);
        let sb = b.get("score").and_then(Value::as_f64).unwrap_or(0.0);
        sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
    });
    let chosen = candidates.first().cloned();
    let chosen_model = chosen
        .as_ref()
        .and_then(|c| c.get("model"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let chosen_provider = chosen
        .as_ref()
        .and_then(|c| c.get("provider"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let launch_args = model_launch_args(adapter_id, chosen_model);
    let launch_env = model_env_for(adapter_id, chosen_model);
    let supported = !launch_args.is_empty()
        || launch_env
            .as_object()
            .map(|o| !o.is_empty())
            .unwrap_or(false);
    let policy_default = policy
        .get("roles")
        .and_then(|r| r.get(clean_role))
        .and_then(|r| r.get("model"))
        .cloned()
        .unwrap_or(Value::Null);
    let reasons: Vec<Value> = if let Some(ch) = &chosen {
        let attempts = ch.get("attempts").and_then(Value::as_u64).unwrap_or(0);
        let hist = if attempts > 0 {
            let sr = ch
                .get("successRate")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .round() as i64;
            format!("{sr}%/{attempts}")
        } else {
            "none".to_string()
        };
        vec![
            Value::String(format!(
                "policyRank={}",
                ch.get("policyRank").and_then(Value::as_u64).unwrap_or(0)
            )),
            Value::String(format!("history={hist}")),
            Value::String(format!("escalation={}", escalate)),
        ]
    } else {
        vec![Value::String("no-candidates".into())]
    };

    let mut out = base.as_object().cloned().unwrap_or_default();
    out.insert(
        "model".into(),
        if chosen_model.is_empty() {
            Value::Null
        } else {
            Value::String(chosen_model.to_string())
        },
    );
    out.insert(
        "provider".into(),
        if chosen_model.is_empty() {
            Value::Null
        } else {
            Value::String(chosen_provider.to_string())
        },
    );
    out.insert(
        "family".into(),
        if chosen_model.is_empty() {
            Value::Null
        } else {
            Value::String(family_of(chosen_model))
        },
    );
    out.insert(
        "source".into(),
        Value::String(if chosen_model.is_empty() {
            "none".into()
        } else {
            "adaptive".into()
        }),
    );
    out.insert(
        "args".into(),
        Value::Array(launch_args.into_iter().map(Value::String).collect()),
    );
    out.insert("env".into(), launch_env);
    out.insert("supported".into(), Value::Bool(supported));
    out.insert("candidates".into(), Value::Array(candidates.clone()));
    out.insert("adaptive".into(), json!({
        "enabled": true,
        "role": clean_role,
        "taskType": task_type,
        "escalate": escalate,
        "difficulty": difficulty,
        "policyDefault": policy_default,
        "selectedScore": chosen.as_ref().and_then(|c| c.get("score")).cloned().unwrap_or(Value::Null),
        "excluded": exclude_models,
        "reasons": reasons,
    }));
    // keep warnings from base
    Ok(Value::Object(out))
}

async fn record_model_outcome(state: &AppState, body: &Value) -> ApiResult<Value> {
    let ok_flag = body
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::invalid("ok 必须是布尔值"))?;
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(200)
        .collect::<String>();
    if model.is_empty() {
        return Err(ApiError::invalid("缺少模型 model"));
    }
    let role = body
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("executor");
    let clean_role = if ROLES.contains(&role) {
        role
    } else {
        "executor"
    };
    let task_type = body
        .get("taskType")
        .and_then(Value::as_str)
        .unwrap_or("general")
        .trim()
        .chars()
        .take(80)
        .collect::<String>();
    let task_type = if task_type.is_empty() {
        "general".to_string()
    } else {
        task_type
    };
    let duration_ms = body
        .get("durationMs")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let duration_ms = (duration_ms.round() as i64).max(0) as u64;
    let escalated = body
        .get("escalated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let record = json!({
        "id": format!("mo_{}", &random_hex(6)),
        "at": chrono::Utc::now().timestamp_millis(),
        "model": model,
        "role": clean_role,
        "taskType": task_type,
        "ok": ok_flag,
        "durationMs": duration_ms,
        "escalated": escalated,
    });
    let store = outcomes_store(state)?;
    let record_clone = record.clone();
    tokio::task::spawn_blocking(move || {
        store.update(|mut current| {
            let arr = current["outcomes"]
                .as_array_mut()
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "模型结果文件结构不合法"))?;
            arr.push(record_clone.clone());
            if arr.len() > MAX_OUTCOMES {
                let drain = arr.len() - MAX_OUTCOMES;
                arr.drain(0..drain);
            }
            Ok(current)
        })
    })
    .await??;
    Ok(json!({"ok": true, "outcome": record}))
}
fn adapters_registry(state: &AppState) -> Value {
    let catalog = state.catalog();
    let adapters = catalog
        .get("adapters")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mapped: Vec<Value> = adapters
        .iter()
        .map(|adapter| {
            let id = adapter.get("id").and_then(Value::as_str).unwrap_or("");
            let status_source = adapter
                .get("statusSource")
                .and_then(Value::as_str)
                .unwrap_or("none");
            let mcp_injection = adapter
                .get("mcpInjection")
                .and_then(Value::as_str)
                .unwrap_or("none");
            let manifest = adapter.get("manifest").cloned().unwrap_or(Value::Null);
            let mut caps = Map::new();
            caps.insert(
                "resumable".into(),
                Value::Bool(adapter.get("resume").map(|v| !v.is_null()).unwrap_or(false)),
            );
            caps.insert(
                "usage".into(),
                Value::Bool(matches!(id, "claude" | "codex" | "pi" | "omp" | "opencode")),
            );
            caps.insert("remote".into(), Value::Bool(false));
            caps.insert(
                "delegatable".into(),
                Value::Bool(manifest.is_string() || status_source == "extension"),
            );
            let mut mcp = Map::new();
            mcp.insert("mode".into(), Value::String(mcp_injection.to_string()));
            mcp.insert("active".into(), Value::Bool(false));
            mcp.insert("detail".into(), Value::Null);
            // legacy detail/active depends on mcpConfig runtime; native has no config injection runtime here.
            json!({
                "id": id,
                "name": adapter.get("name").and_then(Value::as_str).unwrap_or(id),
                "command": adapter.get("command").and_then(Value::as_str).unwrap_or(""),
                "installed": adapter.get("installed").and_then(Value::as_bool).unwrap_or(false),
                "executable": adapter.get("path").cloned().unwrap_or(Value::Null),
                "launch": adapter.get("launch").and_then(Value::as_str).unwrap_or(""),
                "launchArgs": adapter.get("launchArgs").cloned().unwrap_or_else(|| json!([])),
                "resume": adapter.get("resume").cloned().unwrap_or(Value::Null),
                "statusSource": status_source,
                "mcpInjection": Value::Object(mcp),
                "manifest": manifest,
                "manifestVersion": adapter.get("manifestVersion").cloned().unwrap_or(Value::Null),
                "builtin": adapter.get("builtin").and_then(Value::as_bool).unwrap_or(false),
                "capabilities": Value::Object(caps),
            })
        })
        .collect();
    json!({
        "adapters": mapped,
        "registrySize": adapters.len(),
        "statusSources": ["manifest","extension","program-status","none"],
        "mcpInjectionModes": ["mcp","cli-hint","merge","none"],
    })
}

pub(super) async fn handle(
    state: &AppState,
    method: &Method,
    path: &str,
    _query: &Query,
    body: &Value,
) -> Option<ApiResult<Output>> {
    match (method.as_str(), path) {
        ("GET", "/api/adapters/registry") => Some(Ok(ok(adapters_registry(state)))),
        ("GET", "/api/adapters/model-policy") => Some(get_model_policy(state).await.map(ok)),
        ("PUT", "/api/adapters/model-policy") => Some(put_model_policy(state, body).await.map(ok)),
        ("POST", "/api/adapters/model-route") => Some(post_model_route(state, body).await.map(ok)),
        ("POST", "/api/model-route") => Some(post_adaptive_route(state, body).await.map(ok)),
        ("POST", "/api/model-outcome") => Some(record_model_outcome(state, body).await.map(ok)),
        _ => None,
    }
}

async fn get_model_policy(state: &AppState) -> ApiResult<Value> {
    let (providers, provider_error, _file) = list_magpie_providers(state);
    let store = policy_store(state)?;
    let policy = tokio::task::spawn_blocking(move || store.read()).await??;
    Ok(router_status_payload(
        &policy,
        &providers,
        provider_error.as_deref(),
    ))
}

async fn put_model_policy(state: &AppState, body: &Value) -> ApiResult<Value> {
    let reset = body.get("reset").and_then(Value::as_bool).unwrap_or(false);
    let store = policy_store(state)?;
    let policy = if reset {
        tokio::task::spawn_blocking(move || store.update(|_| Ok(default_policy()))).await??
    } else {
        let patch = body.clone();
        if !patch.is_object() {
            return Err(ApiError::new(
                400,
                "INVALID_MODEL_POLICY",
                "modelPolicy 必须是对象",
            ));
        }
        tokio::task::spawn_blocking(move || {
            store.update(|current| {
                let base = normalize_policy(&current)?;
                let mut next = base.as_object().cloned().unwrap_or_default();
                let patch_obj = patch.as_object().cloned().unwrap_or_default();
                if let Some(enabled) = patch_obj.get("enabled") {
                    next.insert(
                        "enabled".into(),
                        Value::Bool(enabled.as_bool().unwrap_or(true)),
                    );
                }
                if let Some(roles_patch) = patch_obj.get("roles").and_then(Value::as_object) {
                    let mut roles = next
                        .get("roles")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    for role in ROLES {
                        if let Some(role_patch) = roles_patch.get(*role) {
                            let base_role = roles
                                .get(*role)
                                .cloned()
                                .unwrap_or_else(|| role_defaults(role));
                            let merged = match (base_role.as_object(), role_patch.as_object()) {
                                (Some(b), Some(p)) => {
                                    let mut m = b.clone();
                                    for (k, v) in p {
                                        m.insert(k.clone(), v.clone());
                                    }
                                    Value::Object(m)
                                }
                                _ => role_patch.clone(),
                            };
                            let normalized = normalize_role(Some(&merged), role).map_err(|e| {
                                let code = match e.body.code.as_deref() {
                                    Some("INVALID_MODEL") => "INVALID_MODEL",
                                    Some("INVALID_PROVIDER") => "INVALID_PROVIDER",
                                    Some("INVALID_PROFILE") => "INVALID_PROFILE",
                                    _ => "INVALID_ARGUMENTS",
                                };
                                StoreError::new(code, 400, e.body.error)
                            })?;
                            roles.insert((*role).to_string(), normalized);
                        }
                    }
                    next.insert("roles".into(), Value::Object(roles));
                }
                if let Some(fallback_patch) = patch_obj.get("fallback").and_then(Value::as_object) {
                    let mut fallback = next
                        .get("fallback")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    if let Some(enabled) = fallback_patch.get("enabled") {
                        fallback.insert(
                            "enabled".into(),
                            Value::Bool(enabled.as_bool().unwrap_or(true)),
                        );
                    }
                    if let Some(roles) = fallback_patch.get("roles").and_then(Value::as_array) {
                        let filtered: Vec<Value> = roles
                            .iter()
                            .filter_map(Value::as_str)
                            .filter(|r| ROLES.contains(r))
                            .take(ROLES.len())
                            .map(|s| Value::String(s.to_string()))
                            .collect();
                        fallback.insert("roles".into(), Value::Array(filtered));
                    }
                    next.insert("fallback".into(), Value::Object(fallback));
                }
                Ok(Value::Object(next))
            })
        })
        .await??
    };
    Ok(json!({"policy": policy}))
}

async fn post_model_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let role = body
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("executor");
    let adapter_id = body.get("adapterId").and_then(Value::as_str);
    let executor_model = body
        .get("executorModel")
        .and_then(Value::as_str)
        .unwrap_or("");
    let (providers, _provider_error, _file) = list_magpie_providers(state);
    let store = policy_store(state)?;
    let policy = tokio::task::spawn_blocking(move || store.read()).await??;
    Ok(role_model_result(
        &policy,
        &providers,
        role,
        adapter_id,
        executor_model,
    ))
}

async fn post_adaptive_route(state: &AppState, body: &Value) -> ApiResult<Value> {
    let role = body
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("executor");
    let adapter_id = body.get("adapterId").and_then(Value::as_str);
    let executor_model = body
        .get("executorModel")
        .and_then(Value::as_str)
        .unwrap_or("");
    let task_type = body
        .get("taskType")
        .and_then(Value::as_str)
        .unwrap_or("general");
    let escalate = body
        .get("escalate")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let difficulty = body
        .get("difficulty")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let exclude_models: Vec<String> = body
        .get("excludeModels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    route_adaptive(
        state,
        role,
        adapter_id,
        executor_model,
        task_type,
        escalate,
        difficulty,
        &exclude_models,
    )
    .await
}
