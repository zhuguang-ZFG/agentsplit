#[tokio::main]
async fn main() {
    let code = agentsplit_server::mcp::cli(std::env::args().skip(1).collect()).await;
    if code != 0 {
        std::process::exit(code);
    }
}
