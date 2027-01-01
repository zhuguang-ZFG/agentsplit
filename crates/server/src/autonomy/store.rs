use crate::ApiResult;
use agentsplit_persistence::{JsonStore, StoreError, StoreSpec};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};

pub(super) fn store(home: &Path) -> ApiResult<JsonStore> {
    let mut spec = StoreSpec::new(
        home.join("autonomy/state.json"),
        json!({"version":1,"goals":[],"runs":[],"decisions":[]}),
    );
    spec.version = Some(1);
    spec.quarantine = false;
    spec.validate = Some(Arc::new(|mut data| {
        for key in ["goals", "runs", "decisions"] {
            let items = data
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .ok_or_else(|| {
                    StoreError::new("STORE_CORRUPT", 500, "自主运行状态文件结构不合法")
                })?;
            items.retain(|item| item["id"].as_str().is_some_and(|id| !id.is_empty()));
        }
        Ok(data)
    }));
    Ok(JsonStore::new(spec)?)
}
