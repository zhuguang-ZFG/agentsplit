//! Desktop capabilities are provided by the native host, behind the same HTTP auth boundary.
use crate::{ApiError, ApiResult, AppState};
use serde_json::Value;
use std::sync::Arc;
pub trait DesktopApi: Send + Sync {
    fn call(&self, action: &str, payload: Value) -> ApiResult<Value>;
}
pub(crate) async fn call(state: &AppState, action: &str, payload: Value) -> ApiResult<Value> {
    let desktop = state.desktop.as_ref().cloned().ok_or_else(|| {
        ApiError::new(
            501,
            "DESKTOP_UNAVAILABLE",
            "This capability requires the native desktop host",
        )
    })?;
    if action == "openMagpiePanel" && !state.magpie.is_panel_url(payload["url"].as_str()).await {
        return Err(ApiError::invalid("只能打开当前托管的 Magpie 管理页面"));
    }
    let action = action.to_string();
    tokio::task::spawn_blocking(move || desktop.call(&action, payload)).await?
}
impl AppState {
    pub fn with_desktop(mut self, desktop: Arc<dyn DesktopApi>) -> Self {
        self.desktop = Some(desktop);
        self
    }
}
