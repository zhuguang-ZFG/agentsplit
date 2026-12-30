use crate::{ApiError, ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use agentsplit_projects::{display_path, resolve_directory, search};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

fn store(state: &AppState) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        state.config.home.join("root-groups.json"),
        json!({"version":1,"groups":[]}),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(std::sync::Arc::new(|mut data| {
        if !data["groups"].is_array() {
            return Err(StoreError::new(
                "STORE_CORRUPT",
                500,
                "多根工作区文件结构不合法",
            ));
        }
        let groups = data["groups"].as_array_mut().unwrap();
        groups.retain(|item| item["id"].is_string() && item["roots"].is_array());
        groups.truncate(40);
        Ok(data)
    }));
    Ok(JsonStore::new(spec)?)
}
fn name(body: &Value) -> ApiResult<String> {
    let name: String = body["name"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    if name.is_empty() {
        return Err(ApiError::invalid("多根工作区名称不能为空"));
    }
    Ok(name)
}
fn roots(body: &Value, base: &Path) -> ApiResult<Vec<String>> {
    let values = body["roots"]
        .as_array()
        .ok_or_else(|| ApiError::invalid("roots 必须是路径数组"))?;
    let mut seen = HashSet::new();
    let mut roots = Vec::new();
    for value in values
        .iter()
        .take(40)
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = display_path(&resolve_directory(value, base)?);
        let key = if cfg!(windows) {
            path.to_lowercase()
        } else {
            path.clone()
        };
        if seen.insert(key) {
            roots.push(path);
        }
        if roots.len() == 20 {
            break;
        }
    }
    if roots.is_empty() {
        return Err(ApiError::invalid("至少添加一个有效根目录"));
    }
    Ok(roots)
}
pub(crate) async fn list(state: &AppState) -> ApiResult<Value> {
    let store = store(state)?;
    let data = tokio::task::spawn_blocking(move || store.read()).await??;
    Ok(json!({"groups":data["groups"]}))
}
pub(crate) async fn mutate(
    state: &AppState,
    action: &str,
    id: &str,
    body: &Value,
) -> ApiResult<Value> {
    let store = store(state)?;
    let next_name = if action == "create" || body.get("name").is_some() {
        Some(name(body)?)
    } else {
        None
    };
    let next_roots = if action == "create" || body.get("roots").is_some() {
        Some(roots(body, &state.config.cwd)?)
    } else {
        None
    };
    let id = if action == "create" {
        format!("rg_{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
    } else {
        id.to_string()
    };
    let action = action.to_string();
    tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let mut result = Value::Null;
        store.update(|mut data| {
            let groups = data["groups"]
                .as_array_mut()
                .ok_or_else(|| StoreError::new("STORE_CORRUPT", 500, "多根工作区文件结构不合法"))?;
            let index = groups.iter().position(|item| item["id"] == id);
            if action != "create" && index.is_none() {
                return Err(StoreError::new("GROUP_NOT_FOUND", 404, "多根工作区不存在"));
            }
            if action == "delete" {
                result = json!({"ok":true,"group":groups.remove(index.unwrap())});
                return Ok(data);
            }
            let name = next_name
                .unwrap_or_else(|| groups[index.unwrap()]["name"].as_str().unwrap_or("").into());
            if groups.iter().any(|item| {
                item["id"] != id
                    && item["name"]
                        .as_str()
                        .is_some_and(|value| value.to_lowercase() == name.to_lowercase())
            }) {
                return Err(StoreError::new("GROUP_EXISTS", 409, "已存在同名多根工作区"));
            }
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let mut group = index
                .map(|index| groups[index].clone())
                .unwrap_or_else(|| json!({"id":id,"createdAt":now}));
            group["name"] = name.into();
            group["updatedAt"] = now.into();
            if let Some(roots) = next_roots {
                group["roots"] = json!(roots);
            }
            if let Some(index) = index {
                groups[index] = group.clone();
            } else {
                groups.push(group.clone());
            }
            if groups.len() > 40 {
                groups.drain(..groups.len() - 40);
            }
            result = json!({"group":group});
            Ok(data)
        })?;
        Ok(result)
    })
    .await?
}
pub(crate) async fn search_group(
    state: &AppState,
    id: &str,
    query: &super::routes::Query,
) -> ApiResult<Value> {
    let data = list(state).await?;
    let group = data["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == id)
        .ok_or_else(|| ApiError::new(404, "GROUP_NOT_FOUND", "多根工作区不存在"))?
        .clone();
    let query = query.clone();
    tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let get = |key: &str|query.get(key).map(String::as_str).unwrap_or("");
        let q = get("q").trim();
        if q.is_empty() { return Err(ApiError::invalid("搜索关键词不能为空")); }
        let limit = get("limit").parse::<usize>().unwrap_or(30).clamp(5,50);
        let options = search::Options { case_sensitive:get("case") == "1",regex:get("regex") == "1",include:get("include").into(),
            exclude:get("exclude").into(),file_type:get("type").into(),offset:0,limit };
        let mut roots = Vec::new(); let mut results = Vec::new();
        for root in group["roots"].as_array().unwrap().iter().filter_map(Value::as_str) {
            match search::search(Path::new(root),q,&options) {
                Ok(data) => {
                    let entries = data["results"].as_array().unwrap();
                    roots.push(json!({"path":root,"ok":true,"count":entries.len(),"truncated":data["truncated"]}));
                    for entry in entries { let mut entry = entry.clone(); entry["root"] = root.into(); results.push(entry); }
                }
                Err(error) => roots.push(json!({"path":root,"ok":false,"count":0,"error":error.to_string()})),
            }
        }
        results.truncate(limit * roots.len().min(8));
        Ok(json!({"groupId":group["id"],"query":q,"roots":roots,"results":results}))
    }).await?
}
