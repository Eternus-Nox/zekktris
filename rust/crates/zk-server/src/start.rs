//! Starting and stopping.

use crate::areas;
use zk_app::app::App;
use zk_app::config::Config;
use zk_app::front::{self, Door};
use zk_app::pass_on::Node;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt as _;
use tokio::net::TcpListener;
use zk_core::log;

/// Node gives itself ten seconds to stop, and stops us first.
const PATIENCE: Duration = Duration::from_secs(8);

/// The exit code.
pub fn run() -> i32 {
    // A test that forgot it would send its made-up notifications to Apple.
    #[cfg(not(feature = "stand-in"))]
    if std::env::var_os("ZK_STAND_IN").is_some() {
        eprintln!("✗ Tests need zk-server built with --features stand-in");
        return 1;
    }
    let config = match Config::read(|name| std::env::var(name).ok()) {
        Ok(config) => config,
        Err(problems) => {
            let lines: String = problems.iter().map(|p| format!("  - {p}\n")).collect();
            eprint!("✗ Invalid environment configuration:\n{lines}");
            return 1;
        }
    };
    log::set_level(config.log_level);
    // Where, and not what: that may quote someone's message.
    std::panic::set_hook(Box::new(|panic| {
        log!(Error, "panicked", at = panic.location().map(ToString::to_string));
    }));
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(4);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(threads).enable_all().build().expect("a runtime");
    let code = runtime.block_on(serve(config));
    // A read of the standard input can't be called off.
    runtime.shutdown_background();
    code
}

async fn serve(config: Config) -> i32 {
    let listener = match TcpListener::bind(config.listen.clone()).await {
        Ok(listener) => listener,
        Err(e) => {
            log!(Error, "cannot listen", err = e.to_string());
            return 1;
        }
    };
    log!(Info, "zk-server listening", host = config.listen.0, port = config.listen.1, node = config.node.to_string(), areas = config.areas.join(","));
    let app = config.app.map(|app| Arc::new(App::start(app, areas::named(&config.areas))));
    let door = Door { node: Node::new(config.node), behind_proxy: config.behind_proxy, app: app.clone() };
    let done = front::serve(listener, door, stop_signal(), PATIENCE).await;
    if !done {
        log!(Error, "zk-server: some requests didn't end in time");
    }
    // Also if somebody's upload on its way to Node is all that is left.
    if let Some(app) = app.filter(|app| app.tasks.have_ended()) {
        app.bus.goodbye().await;
    }
    log!(Info, "zk-server stopped");
    i32::from(!done)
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
