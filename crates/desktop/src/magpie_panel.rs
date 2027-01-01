use crate::host::error;
use agentsplit_server::{ApiError, ApiResult};
use serde_json::{Value, json};
use std::sync::Mutex;
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, webview::NewWindowResponse};
use tauri_plugin_opener::OpenerExt;
use url::Url;

#[derive(Default)]
pub(crate) struct Panel(Mutex<Option<(url::Origin, String)>>);

fn local_url(target: &str) -> ApiResult<Url> {
    let url = Url::parse(target).map_err(|_| ApiError::invalid("管理页面地址不合法"))?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(ApiError::invalid("只允许打开本机 Magpie 管理页面"));
    }
    Ok(url)
}

impl Panel {
    pub(crate) fn open(&self, owner: &WebviewWindow, target: &str) -> ApiResult<Value> {
        let url = local_url(target)?;
        let mut current = self.0.lock().unwrap();
        if let Some((origin, label)) = current.as_ref()
            && let Some(window) = owner.get_webview_window(label)
        {
            if url.origin() == *origin {
                window.navigate(url).map_err(error)?;
                window.show().map_err(error)?;
                window.unminimize().map_err(error)?;
                window.set_focus().map_err(error)?;
                return Ok(json!({"ok":true}));
            }
            window.destroy().map_err(error)?;
        }
        // Never install the authenticated AgentSplit bridge in the gateway webview.
        let label = format!("magpie-{}", uuid::Uuid::new_v4().simple());
        let app = owner.app_handle().clone();
        let allowed = url.origin();
        let origin = allowed.clone();
        WebviewWindowBuilder::new(owner.app_handle(), &label, WebviewUrl::External(url))
            .parent(owner)
            .map_err(error)?
            .title("Magpie 管理")
            .inner_size(1320.0, 880.0)
            .min_inner_size(900.0, 600.0)
            .on_navigation(move |next| next.origin() == allowed)
            .on_new_window(move |target, _| {
                if matches!(target.scheme(), "http" | "https")
                    && target.username().is_empty()
                    && target.password().is_none()
                {
                    let _ = app.opener().open_url(target.as_str(), None::<&str>);
                }
                NewWindowResponse::Deny
            })
            .build()
            .map_err(error)?;
        *current = Some((origin, label));
        Ok(json!({"ok":true}))
    }
}
