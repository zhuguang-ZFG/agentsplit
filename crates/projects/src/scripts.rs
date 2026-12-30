use crate::{ProjectError, ProjectRoot, Result, display_path};
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashSet, io::Read, path::Path};

const MAX_CONFIG: u64 = 512 * 1024;
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name.as_bytes()[0] != b'-'
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '.' | '/' | '-'))
}
fn read_config(project: &ProjectRoot, name: &str) -> Result<Option<String>> {
    match project.dir.symlink_metadata(name) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
        Ok(meta) if meta.is_symlink() || !meta.is_file() || meta.len() > MAX_CONFIG => {
            return Err(ProjectError::new(
                400,
                "INVALID_PACKAGE_JSON",
                format!("{name} 必须是小于 512 KB 的普通文件"),
            ));
        }
        Ok(_) => {}
    }
    let mut bytes = Vec::new();
    project
        .dir
        .open(name)?
        .take(MAX_CONFIG + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CONFIG {
        return Err(ProjectError::new(
            400,
            "INVALID_PACKAGE_JSON",
            "任务配置过大",
        ));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| ProjectError::new(400, "INVALID_PACKAGE_JSON", "任务配置不是 UTF-8"))
}
fn json_comments(text: &str) -> String {
    let mut output = String::new();
    let mut chars = text.chars().peekable();
    let (mut quoted, mut escaped) = (false, false);
    while let Some(c) = chars.next() {
        if quoted {
            output.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                quoted = false;
            }
        } else if c == '"' {
            quoted = true;
            output.push(c);
        } else if c == '/' && chars.peek() == Some(&'/') {
            chars.next();
            for c in chars.by_ref() {
                if c == '\n' || c == '\r' {
                    output.push(c);
                    break;
                }
            }
        } else if c == '/' && chars.peek() == Some(&'*') {
            chars.next();
            let mut previous = '\0';
            for c in chars.by_ref() {
                if previous == '*' && c == '/' {
                    break;
                }
                previous = c;
            }
        } else {
            output.push(c);
        }
    }
    let mut result = String::new();
    let mut chars = output.chars().peekable();
    quoted = false;
    escaped = false;
    while let Some(c) = chars.next() {
        if quoted {
            result.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                quoted = false;
            }
        } else if c == '"' {
            quoted = true;
            result.push(c);
        } else if c != ','
            || !chars
                .clone()
                .find(|c| !c.is_whitespace())
                .is_some_and(|c| c == '}' || c == ']')
        {
            result.push(c);
        }
    }
    result
}
struct Catalog {
    scripts: Vec<Value>,
    sources: Vec<Value>,
    skipped: usize,
}
impl Catalog {
    fn source(&mut self, file: &str, runner: &str, label: String, recipes: Vec<(String, String)>) {
        let mut count = 0;
        let mut seen = HashSet::new();
        for (raw_name, raw_command) in recipes {
            let name = raw_name.trim();
            let command = raw_command.trim();
            if !seen.insert(name.to_string()) {
                continue;
            }
            if self.scripts.len() >= 100
                || !valid_name(name)
                || command.len() > 4000
                || (command.is_empty() && !["make", "just"].contains(&runner))
            {
                self.skipped += 1;
                continue;
            }
            let id = if file == "package.json" {
                name.to_string()
            } else {
                format!("{runner}:{name}")
            };
            let run = if ["make", "just"].contains(&runner) {
                format!("{runner} {name}")
            } else if runner == "deno" {
                format!("deno task {name}")
            } else {
                format!("{runner} run {name}")
            };
            self.scripts.push(
                json!({"id":id,"name":name,"command":command.chars().take(1000).collect::<String>(),
                "runCommand":run,"source":file,"runner":runner}),
            );
            count += 1;
        }
        self.sources
            .push(json!({"id":file,"file":file,"label":label,"runner":runner,"count":count}));
    }
}
pub fn read(root: &Path) -> Result<Value> {
    let project = ProjectRoot::open(root)?;
    let mut catalog = Catalog {
        scripts: Vec::new(),
        sources: Vec::new(),
        skipped: 0,
    };
    let mut package_name = String::new();
    let mut manager = None;
    if let Some(text) = read_config(&project, "package.json")? {
        let package: Value = serde_json::from_str(&text)
            .map_err(|_| ProjectError::new(400, "INVALID_PACKAGE_JSON", "package.json 解析失败"))?;
        if !package.is_object() {
            return Err(ProjectError::new(
                400,
                "INVALID_PACKAGE_JSON",
                "package.json 内容不合法",
            ));
        }
        package_name = package["name"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(200)
            .collect();
        let declared = package["packageManager"]
            .as_str()
            .unwrap_or("")
            .split('@')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let selected = if ["npm", "pnpm", "yarn", "bun"].contains(&declared.as_str()) {
            declared
        } else {
            [
                ("pnpm", "pnpm-lock.yaml"),
                ("yarn", "yarn.lock"),
                ("bun", "bun.lockb"),
                ("bun", "bun.lock"),
                ("npm", "package-lock.json"),
            ]
            .into_iter()
            .find(|(_, file)| project.dir.exists(file))
            .map(|(runner, _)| runner)
            .unwrap_or("npm")
            .to_string()
        };
        let recipes = package["scripts"]
            .as_object()
            .map(|scripts| {
                scripts
                    .iter()
                    .map(|(name, command)| (name.clone(), command.as_str().unwrap_or("").into()))
                    .collect()
            })
            .unwrap_or_default();
        catalog.source(
            "package.json",
            &selected,
            format!("package.json · {selected}"),
            recipes,
        );
        manager = Some(selected);
    }
    for file in ["deno.json", "deno.jsonc"] {
        let Some(text) = read_config(&project, file).ok().flatten() else {
            continue;
        };
        match serde_json::from_str::<Value>(&json_comments(&text)) {
            Ok(parsed) => {
                let recipes = parsed["tasks"]
                    .as_object()
                    .map(|tasks| {
                        tasks
                            .iter()
                            .map(|(name, value)| {
                                let command = if let Some(value) = value.as_str() {
                                    value.into()
                                } else if let Some(values) = value.as_array() {
                                    values
                                        .iter()
                                        .filter_map(Value::as_str)
                                        .map(str::trim)
                                        .filter(|value| !value.is_empty())
                                        .collect::<Vec<_>>()
                                        .join(" && ")
                                } else {
                                    value["command"].as_str().unwrap_or("").to_string()
                                };
                                (name.clone(), command)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                catalog.source(file, "deno", file.into(), recipes);
            }
            Err(_) => catalog.source(file, "deno", format!("{file}（解析失败）"), Vec::new()),
        }
        break;
    }
    for (runner, candidates) in [
        ("make", &["GNUmakefile", "Makefile", "makefile"][..]),
        ("just", &["justfile", "Justfile", ".justfile"][..]),
    ] {
        for file in candidates {
            let Some(text) = read_config(&project, file).ok().flatten() else {
                continue;
            };
            let pattern = Regex::new(if runner == "make" {
                r"^([A-Za-z_][A-Za-z0-9_.-]{0,79})\s*::?([^=]|$)"
            } else {
                r"^([A-Za-z_][A-Za-z0-9_-]{0,79})(?:\s+[^:]*)?:([^=]|$)"
            })
            .unwrap();
            let recipes = text
                .lines()
                .filter(|line| !line.contains(":="))
                .filter_map(|line| {
                    pattern
                        .captures(line)
                        .map(|capture| (capture[1].to_string(), String::new()))
                })
                .collect();
            catalog.source(file, runner, (*file).into(), recipes);
            break;
        }
    }
    Ok(
        json!({"projectPath":display_path(&project.path),"isNodeProject":manager.is_some(),"packageName":package_name,
        "packageManager":manager,"sources":catalog.sources,"scripts":catalog.scripts,"skipped":catalog.skipped}),
    )
}
pub fn resolve(root: &Path, name: &str) -> Result<Value> {
    let name = name.trim();
    if !valid_name(name) {
        return Err(ProjectError::new(
            400,
            "INVALID_SCRIPT_NAME",
            "脚本名称不合法",
        ));
    }
    let mut info = read(root)?;
    if info["sources"].as_array().is_none_or(Vec::is_empty) {
        return Err(ProjectError::new(
            400,
            "NO_PACKAGE_JSON",
            "当前工程没有任务配置",
        ));
    }
    let scripts = info["scripts"].as_array().unwrap();
    let script = scripts
        .iter()
        .find(|script| script["id"] == name)
        .or_else(|| scripts.iter().find(|script| script["name"] == name))
        .ok_or_else(|| ProjectError::new(404, "SCRIPT_NOT_FOUND", "脚本不存在"))?
        .clone();
    info["command"] = script["runCommand"].clone();
    info["script"] = script;
    Ok(info)
}
