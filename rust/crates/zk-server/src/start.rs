//! Starting and stopping.

use crate::config::Config;
use crate::front;
use crate::pass_on::Node;
use std::time::Duration;
use tokio::io::AsyncReadExt as _;
use tokio::net::TcpListener;
use zk_core::log;

/// Node gives itself ten seconds to stop, and stops us first.
const PATIENCE: Duration = Duration::from_secs(8);

/// The exit code.
pub fn run() -> i32 {
    let config = match Config::read(|name| std::env::var(name).ok()) {
        Ok(config) => config,
        Err(problems) => {
            let lines: String = problems.iter().map(|p| format!("  - {p}\n")).collect();
            eprint!("✗ Invalid environment configuration:\n{lines}");
            return 1;
        }
    };
    log::set_level(config.log_level);
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(4);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(threads).enable_all().build().expect("a runtime");
    let code = runtime.block_on(serve(config));
    // A read of the standard input can't be called off.
    runtime.shutdown_background();
    code
}

async fn serve(config: Config) -> i32 {
    let listener = match TcpListener::bind(config.listen).await {
        Ok(listener) => listener,
        Err(e) => {
            log!(Error, "cannot listen", err = e.to_string());
            return 1;
        }
    };
    log!(Info, "zk-server listening", address = config.listen.to_string(), node = config.node.to_string());
    let done = front::serve(listener, Node::new(config.node), stop_signal(), PATIENCE).await;
    if !done {
        log!(Error, "zk-server: some requests didn't end in time");
        return 1;
    }
    log!(Info, "zk-server stopped");
    0
}

/// SIGTERM or Ctrl-C, or the end of whoever started us: the standard input
/// closes with it.
async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("a signal handler");
    let mut int = signal(SignalKind::interrupt()).expect("a signal handler");
    let mut input = tokio::io::stdin();
    let alone = async { while input.read(&mut [0; 64]).await.is_ok_and(|n| n > 0) {} };
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
        () = alone => {}
    }
}
