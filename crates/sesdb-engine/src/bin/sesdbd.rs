use sesdb_engine::{daemon, Paths};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|a| a.to_str())
    {
        Some("--help" | "-h") => {
            println!("Usage: sesdbd [--help | --version]\nRun the local session daemon using SESDB_HOME.");
            return Ok(());
        }
        Some("--version" | "-V") => {
            println!("sesdbd {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        _ => {}
    }
    let descriptor = daemon::run(Paths::default_home())
        .await
        .map_err(std::io::Error::other)?;
    eprintln!("sesdbd listening on {}", descriptor.base_url);
    loop {
        tokio::select! {
            result = tokio::signal::ctrl_c() => { result?; break; }
            _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {
                if !Paths::default_home().descriptor.exists() { break; }
            }
        }
    }
    Ok(())
}
