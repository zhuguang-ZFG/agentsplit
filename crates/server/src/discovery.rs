//! Private native service discovery, without overwriting legacy daemon files.
use crate::{ApiResult, AppState};
use agentsplit_persistence::{JsonStore, StoreSpec};
use serde_json::json;
use std::{
    fs::{File, OpenOptions},
    path::PathBuf,
};

pub struct Registration {
    _lock: File,
    file: PathBuf,
    server_id: String,
}
impl Registration {
    pub fn new(state: &AppState) -> ApiResult<Self> {
        std::fs::create_dir_all(&state.config.home)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(state.config.home.join("native-instance.lock"))?;
        lock.try_lock().map_err(|_| {
            crate::ApiError::new(409, "INSTANCE_RUNNING", "此用户目录已有运行中的原生实例")
        })?;
        let file = state.config.home.join("native-session.json");
        let address = std::net::SocketAddr::new(state.config.host, state.config.port);
        JsonStore::new(StoreSpec::new(&file,json!({})))?.write(json!({"baseUrl":format!("http://{address}"),"token":state.config.token(),"pid":std::process::id(),"startedAt":chrono::Utc::now().timestamp_millis(),"serverId":*state.server_id,"runtime":"rust"}))?;
        Ok(Self {
            _lock: lock,
            file,
            server_id: (*state.server_id).clone(),
        })
    }
    pub fn cleanup(&self) {
        if let Ok(data) = std::fs::read(&self.file)
            && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&data)
            && value["serverId"] == self.server_id
        {
            let _ = std::fs::remove_file(&self.file);
        }
    }
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.cleanup();
    }
}
