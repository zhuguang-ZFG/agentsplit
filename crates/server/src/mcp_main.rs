#[tokio::main]
async fn main() {
    if let Err(error) = agentsplit_server::mcp::cli(std::env::args().skip(1).collect()).await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
