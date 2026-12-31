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
mod bundle;
mod ccs;
mod clipboard_image;
mod comparison;
pub mod config;
mod config_backup;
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
mod root_groups;
mod routes;
mod secret_store;
mod security;
mod session_history;
mod session_index;
mod session_usage;
mod sessions;
mod settings;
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
pub use error::{ApiError, ApiResult};
pub use session_usage::SessionUsageEnv;
pub use state::AppState;

use axum::{
    Router, middleware,
    routing::{any, get},
};
use tower_http::services::{ServeDir, ServeFile};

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

pub async fn serve(
    config: config::ServerConfig,
    stop: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind((config.host, config.port)).await?;
    let mut config = config;
    config.port = listener.local_addr()?.port();
    let state = AppState::new(config).map_err(std::io::Error::other)?;
    if let Err(error) = crate::settings::migrate_settings_secrets(&state.config.home).await {
        eprintln!(
            "[agentsplit-native] settings secret migration failed: {}",
            error.body.error
        );
    }
    let _registration = discovery::Registration::new(&state).map_err(std::io::Error::other)?;
    eprintln!(
        "[agentsplit-native] listening on http://{}:{}",
        state.config.host, state.config.port
    );
    let manager = state.panes.clone();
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
    let automation_background = state.spawn_background_services();
    let monitor_state = state.clone();
    let monitor = tokio::spawn(async move {
        let mut tracks = crate::pane_identity::MonitorState::default();
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
            crate::pane_identity::refresh_all_panes(&monitor_state, &mut tracks).await;
        }
    });
    let result = axum::serve(listener, build_app(state))
        .with_graceful_shutdown(stop)
        .await;
    monitor.abort();
    if let Some(task) = automation_background {
        task.abort();
    }
    manager.close_all();
    result
}
