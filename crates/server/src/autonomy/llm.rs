use super::{plan, schema};
use crate::{ApiError, ApiResult, AppState, repo_map};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};

pub(crate) const LLM_PLANNER_PROVIDERS: &[&str] = &["workbuddy", "zcode"];
const MAX_PROMPT_CHARS: usize = 7600;
const MAX_JSON_PARSE_CHARS: usize = 2 * 1024 * 1024;
const MAX_PROGRESS_CHARS: usize = 400;
const MAX_PROGRESS_EVENTS: usize = 240;
const PROGRESS_HEARTBEAT_MS: u64 = 5000;

fn err(code: &str, status: u16, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}

fn protocol(code: &str, status: u16, message: impl Into<String>) -> ApiError {
    err(code, status, message)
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

pub(crate) fn normalize_planner_provider(value: &str, fallback: &str) -> ApiResult<String> {
    let name = value.trim().to_lowercase();
    if name.is_empty() {
        let fb = fallback.trim().to_lowercase();
        return Ok(if LLM_PLANNER_PROVIDERS.contains(&fb.as_str()) {
            fb
        } else {
            "workbuddy".to_string()
        });
    }
    if LLM_PLANNER_PROVIDERS.contains(&name.as_str()) {
        return Ok(name);
    }
    Err(protocol(
        "INVALID_ARGUMENTS",
        400,
        format!("规划模型来源须为 {}", LLM_PLANNER_PROVIDERS.join(" / ")),
    ))
}

pub(crate) fn extract_assistant_text(raw_output: &Value) -> String {
    match raw_output {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(extract_assistant_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            if let Some(s) = map.get("result").and_then(Value::as_str) {
                return s.to_string();
            }
            if let Some(s) = map.get("text").and_then(Value::as_str) {
                return s.to_string();
            }
            if let Some(s) = map.get("content").and_then(Value::as_str) {
                return s.to_string();
            }
            if let Some(parts) = map.get("content").and_then(Value::as_array) {
                return parts
                    .iter()
                    .filter_map(|part| match part {
                        Value::String(s) => Some(s.clone()),
                        Value::Object(p) => {
                            let ty = p.get("type").and_then(Value::as_str).unwrap_or("");
                            if ty.is_empty() || ty == "text" {
                                p.get("text").and_then(Value::as_str).map(str::to_string)
                            } else {
                                None
                            }
                        }
                        _ => None,
                    })
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
            }
            if let Some(msg) = map.get("message") {
                let nested = extract_assistant_text(msg);
                if !nested.is_empty() {
                    return nested;
                }
            }
            if map.get("steps").is_some_and(Value::is_array) {
                return serde_json::to_string(raw_output).unwrap_or_default();
            }
            String::new()
        }
        _ => String::new(),
    }
}

pub(crate) fn extract_json_object(text: &str) -> ApiResult<Value> {
    let source: String = text.chars().take(MAX_JSON_PARSE_CHARS).collect();
    let source = source.trim();
    if source.is_empty() {
        return Err(protocol(
            "LLM_OUTPUT_INVALID",
            502,
            "模型未返回任何文本内容",
        ));
    }

    if let Ok(parsed) = serde_json::from_str::<Value>(source)
        && parsed.is_object()
    {
        return Ok(parsed);
    }

    // fenced blocks ```json ... ```
    let mut i = 0usize;
    let bytes = source.as_bytes();
    while i < bytes.len() {
        if bytes[i..].starts_with(b"```") {
            let mut j = i + 3;
            while j < bytes.len() && bytes[j] != b'\n' && bytes[j] != b'\r' {
                j += 1;
            }
            // skip line break
            while j < bytes.len() && (bytes[j] == b'\n' || bytes[j] == b'\r') {
                j += 1;
            }
            if let Some(end_rel) = source[j..].find("```") {
                let block = source[j..j + end_rel].trim();
                if !block.is_empty()
                    && let Ok(parsed) = serde_json::from_str::<Value>(block)
                    && parsed.is_object()
                {
                    return Ok(parsed);
                }
                i = j + end_rel + 3;
                continue;
            }
        }
        i += 1;
    }

    // balanced-brace scan ignoring braces inside JSON strings
    let chars: Vec<char> = source.chars().collect();
    let mut start: Option<usize> = None;
    let mut depth: i32 = 0;
    let mut in_string = false;
    let mut escaped = false;
    let mut idx = 0usize;
    while idx < chars.len() {
        let ch = chars[idx];
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            idx += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            idx += 1;
            continue;
        }
        if ch == '{' {
            if depth == 0 {
                start = Some(idx);
            }
            depth += 1;
        } else if ch == '}' && depth > 0 {
            depth -= 1;
            if depth == 0 {
                if let Some(s) = start {
                    let slice: String = chars[s..=idx].iter().collect();
                    if let Ok(parsed) = serde_json::from_str::<Value>(&slice) {
                        let has_steps = parsed.get("steps").is_some_and(Value::is_array)
                            || parsed
                                .get("plan")
                                .and_then(|p| p.get("steps"))
                                .is_some_and(Value::is_array);
                        if parsed.is_object() && has_steps {
                            return Ok(parsed);
                        }
                    }
                }
                start = None;
            }
        }
        idx += 1;
    }

    Err(protocol(
        "LLM_OUTPUT_INVALID",
        502,
        "未能从模型输出中解析出包含 steps 的 JSON 对象",
    ))
}

pub(crate) fn parse_plan_from_output(raw_output: &Value) -> ApiResult<Value> {
    if raw_output.is_object() && !raw_output.is_array() {
        if raw_output.get("steps").is_some_and(Value::is_array) {
            return Ok(raw_output.clone());
        }
        if raw_output
            .get("plan")
            .and_then(|p| p.get("steps"))
            .is_some_and(Value::is_array)
        {
            return Ok(raw_output["plan"].clone());
        }
    }
    let parsed = extract_json_object(&extract_assistant_text(raw_output))?;
    if parsed
        .get("plan")
        .and_then(|p| p.get("steps"))
        .is_some_and(Value::is_array)
        && !parsed.get("steps").is_some_and(Value::is_array)
    {
        return Ok(parsed["plan"].clone());
    }
    Ok(parsed)
}

fn list_project_top_entries(project_path: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(project_path) else {
        return vec![];
    };
    let skip: HashSet<&str> = ["node_modules", ".git", "release", "dist", "build", ".cache"]
        .into_iter()
        .collect();
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let label = if is_dir {
            format!("{name}/")
        } else {
            name.clone()
        };
        let base = label.trim_end_matches('/').to_string();
        if skip.contains(base.as_str()) {
            continue;
        }
        out.push(label);
        if out.len() >= 80 {
            break;
        }
    }
    out.sort();
    out
}

pub(crate) fn sanitize_progress_text(value: &str, max_chars: usize) -> String {
    let limit = max_chars.max(1);
    let mut out = String::new();
    let mut last_space = false;
    for ch in value.chars() {
        let mapped = match ch {
            '\u{0000}'..='\u{0008}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000e}'..='\u{001f}'
            | '\u{007f}' => ' ',
            c if c.is_whitespace() => ' ',
            c => c,
        };
        if mapped == ' ' {
            if last_space || out.is_empty() {
                last_space = true;
                continue;
            }
            last_space = true;
            out.push(' ');
        } else {
            last_space = false;
            out.push(mapped);
        }
        if out.chars().count() >= limit {
            break;
        }
    }
    out.trim().chars().take(limit).collect()
}

struct ProgressInner {
    sink: Option<super::orchestrator::ProgressSink>,
    count: usize,
    max_events: usize,
    max_chars: usize,
    last: String,
    bytes: usize,
    pending_stdout: String,
    pending_stderr: String,
}

#[derive(Clone)]
struct ProgressReporter(std::sync::Arc<std::sync::Mutex<ProgressInner>>);

impl ProgressReporter {
    fn new(sink: Option<super::orchestrator::ProgressSink>) -> Self {
        Self(std::sync::Arc::new(std::sync::Mutex::new(ProgressInner {
            sink,
            count: 0,
            max_events: MAX_PROGRESS_EVENTS,
            max_chars: MAX_PROGRESS_CHARS,
            last: String::new(),
            bytes: 0,
            pending_stdout: String::new(),
            pending_stderr: String::new(),
        })))
    }

    fn emit(&self, text: &str) {
        let Ok(mut g) = self.0.lock() else {
            return;
        };
        let Some(sink) = g.sink.clone() else {
            return;
        };
        if g.count >= g.max_events {
            return;
        }
        let clean = sanitize_progress_text(text, g.max_chars);
        if clean.is_empty() || clean == g.last {
            return;
        }
        g.last = clean.clone();
        g.count += 1;
        drop(g);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (sink)(clean)));
    }

    fn feed(&self, stream: &str, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        let lines_to_emit: Vec<String> = {
            let Ok(mut g) = self.0.lock() else {
                return;
            };
            g.bytes += chunk.len();
            if g.sink.is_none() || g.count >= g.max_events {
                return;
            }
            let pending = if stream == "stderr" {
                &mut g.pending_stderr
            } else {
                &mut g.pending_stdout
            };
            let mut lines = Vec::new();
            for part in chunk.split_inclusive(['\r', '\n']) {
                let end = part.ends_with(['\r', '\n']);
                let cap = (4 * MAX_PROGRESS_CHARS).saturating_sub(pending.len());
                pending.push_str(&part[..part.floor_char_boundary(cap.min(part.len()))]);
                if end {
                    lines.push(std::mem::take(pending));
                }
            }
            lines
        };
        for line in lines_to_emit {
            let trimmed = line.trim();
            if trimmed.len() < 2 {
                continue;
            }
            let first = trimmed.chars().next().unwrap_or(' ');
            if first == '[' || first == '{' {
                self.emit(&format!(
                    "[{stream}] 已接收结构化输出 {} 字节，结束后统一解析",
                    trimmed.len()
                ));
            } else {
                self.emit(&format!("[{stream}] {trimmed}"));
            }
        }
    }

    fn flush(&self) {
        let pending = {
            let Ok(mut g) = self.0.lock() else {
                return;
            };
            [
                ("stdout", std::mem::take(&mut g.pending_stdout)),
                ("stderr", std::mem::take(&mut g.pending_stderr)),
            ]
        };
        for (stream, rest) in pending {
            let trimmed = rest.trim();
            if trimmed.len() >= 2 {
                if trimmed.starts_with(['[', '{']) {
                    self.emit(&format!("[{stream}] 已接收结构化输出"));
                } else {
                    self.emit(&format!("[{stream}] {trimmed}"));
                }
            }
        }
    }

    fn bytes(&self) -> usize {
        self.0.lock().map(|g| g.bytes).unwrap_or(0)
    }
}

fn prompt_schema_hint() -> &'static str {
    r#"{
  "steps": [
    {
      "id": "s1",
      "title": "简短步骤名",
      "spec": "具体做什么、边界与注意事项",
      "deps": [],
      "scope": { "paths": ["src/..."], "forbidden": [] },
      "acceptance": { "commands": ["npm test"], "manualGate": false },
      "isolation": "shared",
      "risk": "low",
      "estimateUsd": 0.5,
      "preferredAgent": ""
    }
  ],
  "openQuestions": []
}"#
}

fn slice_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub(crate) fn build_planner_prompt(
    goal: &Value,
    verify_commands: &[String],
    top_entries: &[String],
    feedback: &str,
    extra_context: &str,
    extra_rules: &str,
) -> String {
    let budget = goal
        .pointer("/constraints/budgetUsd")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let forbidden: Vec<String> = goal
        .pointer("/constraints/forbiddenPaths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let checks = if verify_commands.is_empty() {
        "（未检测到标准脚本，可填 node --version 等安全的只读检查命令）".to_string()
    } else {
        slice_chars(&verify_commands.join(" / "), 800)
    };
    let clean_feedback = slice_chars(feedback.trim(), 1800);
    let tail_for = |text: &str| -> String {
        if text.is_empty() {
            String::new()
        } else {
            format!("\n\n## 上一次输出未通过校验，请修正后重新输出完整 JSON\n{text}")
        }
    };
    let forbidden_joined = forbidden.join(", ");
    let forbidden_text = if forbidden_joined.chars().count() > 500 {
        format!("{}…", slice_chars(&forbidden_joined, 500))
    } else {
        forbidden_joined
    };
    let top_text = slice_chars(&top_entries.join(" "), 500);
    let clean_extra_rules = slice_chars(extra_rules.trim(), 1200);
    let integration = goal.pointer("/policy/integration");
    let integration_branch = integration
        .and_then(|v| v.get("branch"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let integration_base = integration
        .and_then(|v| v.get("base"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let integration_text = if !integration_branch.is_empty() {
        let base = if integration_base.is_empty() {
            String::new()
        } else {
            format!("（基于 {integration_base}）")
        };
        let open_pr = integration
            .and_then(|v| v.get("openPr"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let pr = if open_pr {
            "，合并后创建 PR"
        } else {
            "，仅本地合并、不推送远端"
        };
        format!(
            "集成方式：合并到集成分支 {integration_branch}{base}{pr}；步骤不得包含 git push --force、直接改保护分支或删除目录。"
        )
    } else {
        String::new()
    };

    let brief_source = goal
        .get("brief")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let extra_source = extra_context.to_string();
    let title = slice_chars(goal.get("title").and_then(Value::as_str).unwrap_or(""), 200);
    let project_path = goal
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or("");

    let compose = |brief_slice: &str, extra_slice: &str| -> String {
        let mut parts: Vec<String> = Vec::new();
        parts.push("你是软件项目的任务规划器。只输出一个 JSON 对象，不要输出解释文字，不要使用工具修改任何文件。".into());
        parts.push("## 目标".into());
        parts.push(format!("标题：{title}"));
        if !brief_slice.is_empty() {
            let truncated = if brief_source.chars().count() > brief_slice.chars().count() {
                "（背景过长已截断）"
            } else {
                ""
            };
            parts.push(format!("背景与要求：{brief_slice}{truncated}"));
        }
        parts.push(format!("工程目录：{project_path}"));
        if budget > 0.0 {
            parts.push(format!(
                "预算上限：${budget}（所有步骤 estimateUsd 之和 ×1.5 不得超过预算）"
            ));
        }
        if !forbidden.is_empty() {
            parts.push(format!(
                "禁止修改路径（任何步骤 scope.paths 都不得包含或重叠这些路径）：{forbidden_text}"
            ));
        }
        parts.push(format!("工程推荐验收命令：{checks}"));
        if !top_text.is_empty() {
            parts.push(format!(
                "工程顶层条目（参考用于规划 scope.paths）：{top_text}"
            ));
        }
        if !extra_slice.is_empty() {
            parts.push(format!(
                "## 补充上下文（仓库地图 / 运行现状）\n{extra_slice}"
            ));
        }
        if !integration_text.is_empty() {
            parts.push(integration_text.clone());
        }
        parts.push("## 规划规则".into());
        parts.push("1. 输出 2–12 个可执行步骤，id 用 s1、s2…，deps 填前置步骤 id 数组（表示依赖 DAG，不得循环依赖）。".into());
        parts.push("2. 修改代码的步骤必须写 acceptance.commands（优先选上面的推荐验收命令，且命令必须安全只读，禁止 git push/reset 等）；纯分析调研步骤可设 acceptance.manualGate=true 与 commands:[]。".into());
        parts.push("3. 每个步骤 scope.paths 填工程内相对路径数组（如 [\"src/server.js\"] 或 [\"src/autonomy\"]），不要填绝对路径或 ..；不同并行步骤尽量不要改同一批文件，若重叠请显式加 deps 串行。".into());
        parts.push("4. 会修改同一批文件的步骤 isolation 建议填 worktree，纯阅读或轻量步骤填 shared。risk 取 low/medium/high，estimateUsd 为预估美元成本数字。".into());
        parts.push(
            "5. openQuestions 放仍需人类拍板的问题（没有则空数组），不要用步骤假装已回答。".into(),
        );
        if !clean_extra_rules.is_empty() {
            parts.push(format!(
                "## 本轮附加要求（优先级最高，覆盖上面冲突的默认条数等说明）\n{clean_extra_rules}"
            ));
        }
        parts.push("## 输出 JSON 结构".into());
        parts.push(prompt_schema_hint().to_string());
        parts.join("\n")
    };

    let mut brief_chars = 3000usize;
    let mut extra_chars = 3200usize;
    let mut feedback_chars = clean_feedback.chars().count();
    let mut prompt = String::new();
    for _ in 0..16 {
        let brief_slice = slice_chars(&brief_source, brief_chars);
        let extra_slice = slice_chars(&extra_source, extra_chars);
        let fb_slice = slice_chars(&clean_feedback, feedback_chars);
        prompt = format!(
            "{}{}",
            compose(&brief_slice, &extra_slice),
            tail_for(&fb_slice)
        );
        if prompt.chars().count() <= MAX_PROMPT_CHARS {
            break;
        }
        let overflow = prompt.chars().count().saturating_sub(MAX_PROMPT_CHARS) + 40;
        let shrink = |value: usize, amount: usize| -> usize {
            value.saturating_sub((amount as f64 / 3.0).ceil() as usize)
        };
        brief_chars = shrink(brief_chars, overflow);
        extra_chars = shrink(extra_chars, overflow);
        feedback_chars = shrink(feedback_chars, overflow);
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        // keep tail (rules/schema) as JS does
        let total = prompt.chars().count();
        let skip = total.saturating_sub(MAX_PROMPT_CHARS);
        prompt = prompt.chars().skip(skip).collect();
    }
    prompt
}

fn normalize_llm_candidate(raw_plan: &Value, verify_commands: &[String]) -> ApiResult<Value> {
    let source = if raw_plan.is_object() {
        raw_plan.clone()
    } else {
        json!({})
    };
    let defaults: Vec<String> = verify_commands
        .iter()
        .filter(|s| !s.is_empty())
        .take(2)
        .cloned()
        .collect();
    let raw_steps = source
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut steps: Vec<Value> = Vec::new();
    for step in raw_steps {
        let Some(map) = step.as_object() else {
            steps.push(step);
            continue;
        };
        let mut out = map.clone();
        let mut acceptance = match out.get("acceptance") {
            Some(Value::Object(a)) => a.clone(),
            Some(Value::Array(arr)) => {
                let mut m = serde_json::Map::new();
                m.insert("commands".into(), Value::Array(arr.clone()));
                m
            }
            _ => serde_json::Map::new(),
        };
        let has_commands = acceptance
            .get("commands")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        let manual_gate = acceptance
            .get("manualGate")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !has_commands && !manual_gate && !defaults.is_empty() {
            acceptance.insert("commands".into(), json!(defaults));
        }
        out.insert("acceptance".into(), Value::Object(acceptance));
        steps.push(Value::Object(out));
    }
    let open_questions = source
        .get("openQuestions")
        .cloned()
        .unwrap_or_else(|| json!([]));
    schema::normalize_plan(&json!({ "steps": steps, "openQuestions": open_questions }))
}

async fn run_external_agent(
    provider: &str,
    input: &Value,
    home: &std::path::Path,
    progress: &ProgressReporter,
) -> ApiResult<crate::mcp::external::ExternalRunResult> {
    let reporter = progress.clone();
    let started = Instant::now();
    let run = crate::mcp::external::run_external_agent_with_progress(
        provider,
        input,
        home,
        Some(std::sync::Arc::new(move |label, chunk| {
            reporter.feed(label, chunk)
        })),
    );
    tokio::pin!(run);
    loop {
        tokio::select! {
            result=&mut run=>{progress.flush();return result;},
            _=tokio::time::sleep(Duration::from_millis(PROGRESS_HEARTBEAT_MS))=>progress.emit(&format!("仍在等待 {provider} 输出… 已用 {}s",started.elapsed().as_secs())),
        }
    }
}

fn goal_project_path(goal: &Value) -> String {
    goal.get("projectPath")
        .or_else(|| goal.get("project_path"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn input_string(input: &Value, key: &str) -> String {
    input
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn input_u64(input: &Value, key: &str, default: u64) -> u64 {
    input.get(key).and_then(Value::as_u64).unwrap_or(default)
}

fn input_usize(input: &Value, key: &str, default: usize) -> usize {
    input
        .get(key)
        .and_then(Value::as_u64)
        .map(|v| v as usize)
        .unwrap_or(default)
}

pub(super) async fn generate(
    state: &AppState,
    goal: &Value,
    input: &Value,
    commands: &[String],
    extra: &str,
    progress: Option<super::orchestrator::ProgressSink>,
) -> ApiResult<Value> {
    let project_path = goal_project_path(goal);
    if project_path.is_empty() {
        return Err(protocol("INVALID_ARGUMENTS", 400, "缺少目标工程目录"));
    }
    let project = PathBuf::from(&project_path);
    if !project.is_absolute() || !project.is_dir() {
        return Err(protocol(
            "INVALID_ARGUMENTS",
            400,
            format!("目标工程目录无效：{project_path}"),
        ));
    }

    let provider_default =
        std::env::var("AGENTSPLIT_LLM_PLANNER").unwrap_or_else(|_| "workbuddy".into());
    let provider_input = input_string(input, "provider");
    let provider = normalize_planner_provider(&provider_input, &provider_default)?;

    let per_call_timeout_ms = input_u64(input, "timeoutMs", 180_000).clamp(5_000, 600_000);
    let max_retries = input_usize(input, "maxRetries", 1).min(3);
    let model = slice_chars(&input_string(input, "model"), 100);
    let auto_serialize = input
        .get("autoSerialize")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let extra_rules = input_string(input, "extraRules");

    let budget_usd = goal
        .pointer("/constraints/budgetUsd")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let forbidden_paths: Vec<String> = goal
        .pointer("/constraints/forbiddenPaths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let top_entries = list_project_top_entries(&project_path);
    let focus_text = format!(
        "{} {}",
        goal.get("title").and_then(Value::as_str).unwrap_or(""),
        goal.get("brief").and_then(Value::as_str).unwrap_or("")
    );
    let repo_context = if extra.trim().is_empty() {
        repo_map::build_planner_repo_context(&project_path, &focus_text, 2400.0)
    } else {
        let base = repo_map::build_planner_repo_context(&project_path, &focus_text, 1600.0);
        let extra_trimmed = slice_chars(extra.trim(), 2400);
        if base.trim().is_empty() {
            format!("## 重规划附加上下文\n{extra_trimmed}")
        } else {
            format!("{base}\n\n## 重规划附加上下文\n{extra_trimmed}")
        }
    };

    let started = Instant::now();
    let mut attempts: Vec<Value> = Vec::new();
    let mut feedback = String::new();
    let reporter = ProgressReporter::new(progress);
    let total_attempts = max_retries + 1;

    for attempt in 0..=max_retries {
        reporter.emit(&format!(
            "第 {}/{} 次尝试：{} 只读 plan 模式生成计划",
            attempt + 1,
            total_attempts,
            provider
        ));
        let prompt = build_planner_prompt(
            goal,
            commands,
            &top_entries,
            &feedback,
            &repo_context,
            &extra_rules,
        );
        reporter.emit(&format!(
            "提示词已发送（{} 字符），等待 {} 返回…",
            prompt.chars().count(),
            provider
        ));

        let call_started = Instant::now();
        let request = json!({"cwd":project,"prompt":prompt,"mode":"plan","permissionMode":"plan","timeoutMs":per_call_timeout_ms,"model":model});
        let run = run_external_agent(&provider, &request, &state.config.home, &reporter).await?;

        if !run.ok {
            let message = run
                .hint
                .or(run.error)
                .unwrap_or_else(|| compact(run.stderr, 800));
            attempts.push(json!({"attempt": attempt + 1, "ok": false, "code": "LLM_PROVIDER_ERROR", "error": compact(&message, 800)}));
            reporter.emit(&format!("本次尝试未通过：{}", compact(&message, 300)));
            feedback = format!(
                "错误码：LLM_PROVIDER_ERROR\n问题：{}\n请严格遵守 JSON 结构与路径/验收/预算规则，只输出修正后的 JSON。",
                compact(&message, 800)
            );
            if attempt < max_retries {
                reporter.emit(&format!(
                    "将把校验错误反馈给模型重试（还剩 {} 次）",
                    max_retries - attempt
                ));
            }
            continue;
        }

        reporter.emit(&format!(
            "模型返回（{}ms，输出 {} 字节），正在解析 JSON 计划…",
            call_started.elapsed().as_millis(),
            reporter.bytes()
        ));
        let parsed = match parse_plan_from_output(&run.output) {
            Ok(v) => v,
            Err(e) => {
                let message = compact(e.body.error, 800);
                attempts.push(json!({"attempt": attempt + 1, "ok": false, "code": e.body.code, "error": message}));
                reporter.emit(&format!("本次尝试未通过：{}", message));
                feedback = format!(
                    "错误码：{}\n问题：{}\n请严格遵守 JSON 结构与路径/验收/预算规则，只输出修正后的 JSON。",
                    e.body.code.as_deref().unwrap_or("LLM_OUTPUT_INVALID"),
                    message
                );
                if attempt < max_retries {
                    reporter.emit(&format!(
                        "将把校验错误反馈给模型重试（还剩 {} 次）",
                        max_retries - attempt
                    ));
                }
                continue;
            }
        };

        let normalized = match normalize_llm_candidate(&parsed, commands) {
            Ok(v) => v,
            Err(e) => {
                let message = compact(e.body.error, 800);
                attempts.push(json!({"attempt": attempt + 1, "ok": false, "code": e.body.code, "error": message}));
                reporter.emit(&format!("本次尝试未通过：{}", message));
                feedback = format!(
                    "错误码：{}\n问题：{}\n请严格遵守 JSON 结构与路径/验收/预算规则，只输出修正后的 JSON。",
                    e.body.code.as_deref().unwrap_or("LLM_OUTPUT_INVALID"),
                    message
                );
                if attempt < max_retries {
                    reporter.emit(&format!(
                        "将把校验错误反馈给模型重试（还剩 {} 次）",
                        max_retries - attempt
                    ));
                }
                continue;
            }
        };

        let validation =
            plan::validate_plan(&normalized, budget_usd, &forbidden_paths, auto_serialize);
        let ok = validation
            .get("ok")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !ok {
            let errs = validation
                .get("errors")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let message = if errs.is_empty() {
                "计划未通过校验".to_string()
            } else {
                errs.iter()
                    .filter_map(|e| e.get("message").and_then(Value::as_str))
                    .take(8)
                    .collect::<Vec<_>>()
                    .join("；")
            };
            let message = compact(message, 800);
            attempts.push(json!({"attempt": attempt + 1, "ok": false, "code": "PLAN_INVALID", "error": message}));
            reporter.emit(&format!("本次尝试未通过：{}", compact(&message, 300)));
            feedback = format!(
                "错误码：PLAN_INVALID\n问题：{}\n请严格遵守 JSON 结构与路径/验收/预算规则，只输出修正后的 JSON。",
                message
            );
            if attempt < max_retries {
                reporter.emit(&format!(
                    "将把校验错误反馈给模型重试（还剩 {} 次）",
                    max_retries - attempt
                ));
            }
            continue;
        }

        let final_plan = validation.get("plan").cloned().unwrap_or(normalized);
        let estimate = validation
            .get("estimateUsd")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let step_count = final_plan
            .get("steps")
            .and_then(Value::as_array)
            .map(|a| a.len())
            .unwrap_or(0);
        attempts.push(json!({"attempt": attempt + 1, "ok": true}));
        reporter.emit(&format!(
            "计划已通过校验：{} 步，预估成本 ${:.2}",
            step_count, estimate
        ));
        return Ok(json!({
            "plan": final_plan,
            "planner": format!("llm:{provider}"),
            "provider": provider,
            "model": model,
            "attempts": attempt + 1,
            "durationMs": started.elapsed().as_millis() as u64,
        }));
    }

    let last_error = attempts
        .last()
        .and_then(|a| a.get("error"))
        .and_then(Value::as_str)
        .unwrap_or("未知错误")
        .to_string();
    Err(protocol(
        "LLM_PLAN_FAILED",
        502,
        format!(
            "{provider} 规划在 {} 次尝试后仍未产出合法计划：{last_error}",
            attempts.len()
        ),
    ))
}
