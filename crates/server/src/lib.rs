//! Native HTTP, WebSocket and application services.
mod agent_metrics;
mod agent_probe;
mod agent_resources;
mod agent_status;
mod agents;
mod audit;
mod automation;
#[cfg_attr(not(test), allow(dead_code))]
mod automation_store;
mod autonomy;
mod bundle;
mod ccs;
mod checkpoints;
mod clipboard_image;
mod comparison;
pub mod config;
mod config_backup;
mod delegation_archive;
pub mod desktop;
mod diagnostics;
pub mod discovery;
mod embit;
mod error;
mod experience;
mod external_resume;
mod git;
mod github;
mod knowledge;
mod magpie_cli;
mod magpie_manager;
mod manifests;
pub mod mcp;
mod mcp_injection;
mod memory;
mod merge_desk;
mod newapi;
mod open_file;
mod pane_identity;
mod pane_store;
mod patch;
mod ports;
mod process;
mod processes;
mod project_budgets;
mod remote_command;
mod remote_exec;
mod remote_fetch;
mod remote_files;
mod remote_jobs;
mod remote_node_import;
mod remote_probe;
mod remote_runtime;
mod remote_ssh;
mod remote_sync;
mod remote_worker;
mod remote_workspace_select;
mod remote_workspaces;
mod repo_map;
mod review_diff;
mod root_groups;
mod routes;
mod secret_store;
mod security;
mod session_history;
mod session_index;
mod session_usage;
mod sessions;
mod settings;
mod shell;
mod state;
pub mod task_dispatch;
mod task_dispatch_route;
mod task_execution;
mod tasks;
mod team_sync;
mod usage_index;
mod verify;
mod webhook;
mod webhook_outbox;
mod websocket;
mod worktree_checks;
pub use error::{ApiError, ApiResult};
pub use session_usage::SessionUsageEnv;
pub use state::AppState;

use axum::{
    Router, middleware,
    routing::{any, get},
};
use tower_http::services::{ServeDir, ServeFile};

fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for &byte in value.as_bytes() {
        let ch = byte as char;
        if ch.is_ascii_alphanumeric()
            || matches!(ch, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')')
        {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
pub fn build_app(state: AppState) -> Router {
    let assets = state.config.assets_dir.clone();
    let mut app = Router::new()
        .route(
            "/healthz",
            get(|| async { axum::Json(agentsplit_protocol::HealthResponse::default()) }),
        )
        .route("/ws", get(websocket::upgrade))
        .route("/api/{*path}", any(routes::dispatch));
    for (name, relative) in [
        ("xterm.js", "@xterm/xterm/lib/xterm.js"),
        ("xterm.css", "@xterm/xterm/css/xterm.css"),
        ("addon-fit.js", "@xterm/addon-fit/lib/addon-fit.js"),
        ("addon-webgl.js", "@xterm/addon-webgl/lib/addon-webgl.js"),
        ("addon-search.js", "@xterm/addon-search/lib/addon-search.js"),
        (
            "addon-web-links.js",
            "@xterm/addon-web-links/lib/addon-web-links.js",
        ),
        (
            "addon-unicode11.js",
            "@xterm/addon-unicode11/lib/addon-unicode11.js",
        ),
        ("addon-image.js", "@xterm/addon-image/lib/addon-image.js"),
    ] {
        app = app.route_service(
            &format!("/vendor/{name}"),
            ServeFile::new(state.config.vendor_dir.join(relative)),
        );
    }
    app.fallback_service(ServeDir::new(assets).append_index_html_on_directories(true))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security::guard,
        ))
        .with_state(state)
}

// The opener only receives a private file path, never the token in argv.
fn launch_browser(config: &config::ServerConfig) -> std::io::Result<()> {
    use std::io::Write;
    let address = config.client_address();
    if config.token().is_empty() {
        return open::that_detached(format!("http://{address}/"));
    }
    let token: String = url::form_urlencoded::byte_serialize(config.token().as_bytes()).collect();
    let mut file = tempfile::Builder::new()
        .prefix("agentsplit-open-")
        .suffix(".html")
        .tempfile()?;
    write!(
        file,
        r#"<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>location.replace("http://{address}/#token={token}")</script>"#
    )?;
    let path = file.into_temp_path();
    open::that_detached(&path)?;
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        drop(path);
    });
    Ok(())
}

pub async fn serve(
    config: config::ServerConfig,
    stop: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind((config.host, config.port)).await?;
    let mut config = config;
    config.port = listener.local_addr()?.port();
    let state = AppState::new(config).map_err(std::io::Error::other)?;
    let _registration = discovery::Registration::new(&state).map_err(std::io::Error::other)?;
    eprintln!(
        "[agentsplit-native] listening on http://{}",
        listener.local_addr()?
    );
    if state.config.token().is_empty() {
        eprintln!("[agentsplit-native] 警告：访问令牌已禁用，本机其他用户可控制终端。");
    } else {
        eprintln!(
            "[agentsplit-native] 登录信息保存在 {}",
            state.config.home.join("native-session.json").display()
        );
    }
    serve_listener(listener, state, stop).await
}

/// CLI and desktop share startup, pane ownership and graceful shutdown.
pub async fn serve_listener(
    listener: tokio::net::TcpListener,
    state: AppState,
    stop: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    if let Err(error) = crate::settings::migrate_settings_secrets(&state.config.home).await {
        eprintln!(
            "[agentsplit-native] settings secret migration failed: {}",
            error.body.error
        );
    }
    state.initialize_panes();
    if state.config.open_browser
        && let Err(error) = launch_browser(&state.config)
    {
        eprintln!("[agentsplit-native] 无法打开浏览器：{error}");
    }
    let owner = state.clone();
    let shutdown_signal = state.shutdown_signal.clone();
    let stop = async move {
        tokio::select! {
            _ = stop => {}
            _ = shutdown_signal.notified() => {}
        }
    };
    if state.magpie.auto_start_enabled() {
        let auto_state = state.clone();
        tokio::spawn(async move {
            let _ = auto_state.magpie.start(&auto_state).await;
        });
    }
    let automation_background = state.automation.spawn_background(state.clone());
    let result = axum::serve(listener, build_app(state))
        .with_graceful_shutdown(stop)
        .await;
    if let Some(task) = automation_background {
        task.abort();
    }
    owner.shutdown_magpie().await;
    owner.shutdown_panes(false);
    result
}
