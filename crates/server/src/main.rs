use agentsplit_server::{config::ServerConfig, serve};
use clap::Parser;
use std::{net::IpAddr, path::PathBuf};

#[derive(Parser)]
#[command(
    name = "agentsplit-native",
    version,
    about = "AgentSplit native Rust service"
)]
struct Arguments {
    #[arg(long, default_value = "127.0.0.1")]
    host: IpAddr,
    #[arg(short, long, default_value_t = 4310)]
    port: u16,
    #[arg(short = 'C', long)]
    cwd: Option<PathBuf>,
    #[arg(long, env = "AGENTSPLIT_HOME")]
    home: Option<PathBuf>,
    #[arg(long)]
    assets: Option<PathBuf>,
    #[arg(long)]
    vendor: Option<PathBuf>,
    #[arg(long, default_value_t = 6)]
    max_panes: usize,
    #[arg(long, env = "AGENTSPLIT_TOKEN", hide_env_values = true)]
    token: Option<String>,
    #[arg(long)]
    no_token: bool,
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Arguments::parse();
    let mut config = ServerConfig::default();
    config.host = args.host;
    config.port = args.port;
    config.max_panes = args.max_panes;
    if let Some(path) = args.cwd {
        config.cwd = path;
    }
    if let Some(path) = args.home {
        config.home = path;
    }
    if let Some(path) = args.assets {
        config.assets_dir = path;
    }
    if let Some(path) = args.vendor {
        config.vendor_dir = path;
    }
    if let Some(token) = args.token {
        config = config.with_token(token);
    }
    if args.no_token {
        config = config.with_token(String::new());
    }
    config.validate()?;
    serve(config, async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}
