use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
};

#[derive(Clone)]
pub struct ServerConfig {
    pub host: IpAddr,
    pub port: u16,
    pub cwd: PathBuf,
    pub home: PathBuf,
    pub assets_dir: PathBuf,
    pub vendor_dir: PathBuf,
    pub magpie_config_dir: Option<PathBuf>,
    pub gh_program: Option<String>,
    pub max_panes: usize,
    pub restore_panes: bool,
    pub open_browser: bool,
    pub process_scan: bool,
    pub(crate) token: String,
    pub(crate) read_token: Option<String>,
    /// Optional test/embedding override for local session history roots.
    pub session_usage_env: Option<crate::SessionUsageEnv>,
}
impl Default for ServerConfig {
    fn default() -> Self {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let assets = std::env::current_exe()
            .ok()
            .and_then(|exe| bundled_assets(&exe))
            .unwrap_or_else(|| root.clone());
        Self {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 4310,
            cwd: std::env::current_dir().unwrap_or_else(|_| root.clone()),
            home: std::env::var_os("AGENTSPLIT_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    dirs::home_dir()
                        .unwrap_or_else(|| root.clone())
                        .join(".agentsplit")
                }),
            assets_dir: assets.join("public"),
            vendor_dir: assets.join("node_modules"),
            magpie_config_dir: None,
            gh_program: None,
            max_panes: 6,
            restore_panes: true,
            open_browser: false,
            process_scan: std::env::var("AGENTSPLIT_PROCESS_SCAN").as_deref() != Ok("0"),
            token: std::env::var("AGENTSPLIT_TOKEN").unwrap_or_else(|_| new_token()),
            read_token: std::env::var("AGENTSPLIT_READ_TOKEN")
                .ok()
                .filter(|token| !token.is_empty()),
            session_usage_env: None,
        }
    }
}
fn bundled_assets(executable: &std::path::Path) -> Option<PathBuf> {
    let directory = executable.parent()?;
    [Some(directory), directory.parent()]
        .into_iter()
        .flatten()
        .map(|base| base.join("native-assets"))
        .find(|base| {
            base.join("public/index.html").is_file() && base.join("node_modules/@xterm").is_dir()
        })
}

impl ServerConfig {
    // Wildcard bind addresses are not valid browser or MCP destinations.
    pub(crate) fn client_address(&self) -> std::net::SocketAddr {
        let host = match self.host {
            IpAddr::V4(ip) if ip.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
            IpAddr::V6(ip) if ip.is_unspecified() => std::net::Ipv6Addr::LOCALHOST.into(),
            host => host,
        };
        std::net::SocketAddr::new(host, self.port)
    }
    pub fn with_token(mut self, token: String) -> Self {
        self.token = token;
        self
    }
    pub fn with_read_token(mut self, token: Option<String>) -> Self {
        self.read_token = token.filter(|value| !value.is_empty());
        self
    }
    pub fn with_session_usage_env(mut self, env: crate::SessionUsageEnv) -> Self {
        self.session_usage_env = Some(env);
        self
    }
    pub fn token(&self) -> &str {
        &self.token
    }
    pub fn validate(&self) -> Result<(), String> {
        if !self.host.is_loopback() && self.token.is_empty() {
            return Err("Non-loopback listeners require an access token".into());
        }
        if !(1..=24).contains(&self.max_panes) {
            return Err("max-panes must be between 1 and 24".into());
        }
        if !self.cwd.is_dir() {
            return Err("Working directory does not exist".into());
        }
        Ok(())
    }
}
pub fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_sidecar_resolves_resources_outside_bin() {
        let temp = tempfile::tempdir().unwrap();
        let assets = temp.path().join("native-assets");
        std::fs::create_dir_all(assets.join("public")).unwrap();
        std::fs::create_dir_all(assets.join("node_modules/@xterm")).unwrap();
        std::fs::write(assets.join("public/index.html"), "installed").unwrap();
        assert_eq!(
            bundled_assets(&temp.path().join("bin/agentsplit-native.exe")),
            Some(assets)
        );
    }
}
