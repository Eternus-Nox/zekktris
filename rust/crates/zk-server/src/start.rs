//! Starting and stopping.

use crate::{areas, checks, jobs, operator, watch};
use zk_app::app::App;
use zk_app::config::Config;
use zk_app::front::{self, Door};
use zk_app::pass_on::Node;
use zk_accounts::by_hand::seal_open_codes;
use zk_accounts::first_admin;
use zk_admin::areas::{health, security};
use std::future::pending;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt as _;
use tokio::net::TcpListener;
use tokio::time::{sleep, timeout};
use zk_core::{log, open_files};

/// Node gives itself ten seconds to stop, and stops us first.
const PATIENCE: Duration = Duration::from_secs(8);
/// Until Redis and the database are there, for somebody who waits.
const SOON: Duration = Duration::from_secs(10);

/// Without words it serves. `job <name>` does one of the jobs, once, and ends;
/// what else there is, is in `operator`. The exit code.
pub fn run(words: Vec<String>) -> i32 {
    if words == ["vapid-keys"] {
        operator::vapid_keys();
        return 0;
    }
    // A test that forgot it would send its made-up notifications to Apple.
    #[cfg(not(feature = "stand-in"))]
    if std::env::var_os("ZK_STAND_IN").is_some() {
        eprintln!("✗ Tests need zk-server built with --features stand-in");
        return 1;
    }
    // What somebody asks for by hand is done, whether or not anything else is.
    let by_hand = (!words.is_empty()).then(|| "all".to_owned());
    let config = match Config::read(|name| by_hand.clone().filter(|_| name == "RUST_AREAS").or_else(|| std::env::var(name).ok())) {
        Ok(config) => config,
        Err(problems) => {
            let lines: String = problems.iter().map(|p| format!("  - {p}\n")).collect();
            eprint!("✗ Invalid environment configuration:\n{lines}");
            return 1;
        }
    };
    log::set_level(config.log_level);
    open_files::raise();
    // Where, and not what: that may quote someone's message.
    std::panic::set_hook(Box::new(|panic| {
        log!(Error, "panicked", at = panic.location().map(ToString::to_string));
    }));
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(4);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(threads).enable_all().build().expect("a runtime");
    let code = match &words[..] {
        [] => runtime.block_on(serve(config)),
        [job, name] if job == "job" => runtime.block_on(one_job(name, config)),
        [command, words @ ..] => runtime.block_on(operator::run(command, words, config)),
    };
    // A read of the standard input can't be called off.
    runtime.shutdown_background();
    code
}

async fn serve(config: Config) -> i32 {
    // Node does all of this before it starts us.
    let is_alone = config.node.is_none();
    if is_alone && !checks::pass(&config, false).await {
        return 1;
    }
    let listener = match TcpListener::bind(config.listen.clone()).await {
        Ok(listener) => listener,
        Err(e) => {
            log!(Error, "cannot listen", err = e.to_string());
            return 1;
        }
    };
    log!(Info, "zk-server listening", host = config.listen.0, port = config.listen.1, node = config.node.map_or("none".into(), |node| node.to_string()), areas = config.areas.join(","));
    let mut routes = areas::named(&config.areas);
    if is_alone {
        routes.extend(health::ROUTES);
    }
    let app = config.app.map(|app| Arc::new(App::start(app, routes)));
    if let Some(app) = &app {
        if is_alone {
            before_anybody_comes(app).await;
        }
        app.storage.measure_soon();
        zk_app::jobs::start(app, &jobs::all());
    }
    if is_alone {
        listener.local_addr().map(watch::start).ok();
    }
    let door = Door { node: config.node.map(Node::new), behind_proxy: config.behind_proxy, app: app.clone() };
    let done = front::serve(listener, door, stop_signal(is_alone), PATIENCE).await;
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

/// What an older version may have left to do, who is to be the first admin, and
/// which words nobody may write. Whether it works or not, the server is there for
/// everybody.
async fn before_anybody_comes(app: &App) {
    first_admin::at_start(app).await;
    match seal_open_codes(&app.db, &app.sealed).await {
        Ok(0) => {}
        Ok(codes) => log!(Info, "encrypted the stored recovery codes", codes = codes),
        Err(why) => log!(Error, "encrypting the stored recovery codes failed", err = why),
    }
    match security::words_to_begin_with(&app.db).await {
        Ok(0) => {}
        Ok(words) => log!(Info, "seeded default banned-words list", words = words),
        Err(why) => log!(Error, "banned-words seed failed", err = why.to_string()),
    }
}

/// As if it were time for it.
async fn one_job(name: &str, config: Config) -> i32 {
    let all = jobs::all();
    let Some(job) = all.iter().find(|job| job.name == name) else {
        let names: Vec<&str> = all.iter().map(|job| job.name).collect();
        return cannot(&format!("There is no such job here. There are: {}", names.join(", ")));
    };
    let Some(app) = config.app else { return cannot("RUST_AREAS is empty: nothing is done in Rust") };
    let app = Arc::new(App::start(app, Vec::new()));
    let ready = async {
        while !app.ids.ready() {
            sleep(Duration::from_millis(10)).await;
        }
    };
    if timeout(SOON, ready).await.is_err() {
        return cannot("Redis does not answer");
    }
    let (begun, done) = (Instant::now(), zk_app::jobs::run(&app, job).await);
    // What it has begun, like notifications.
    app.tasks.ended().await;
    app.bus.goodbye().await;
    println!("{} {name}, {} ms", if done { "done:" } else { "failed:" }, begun.elapsed().as_millis());
    i32::from(!done)
}

fn cannot(why: &str) -> i32 {
    eprintln!("✗ {why}");
    1
}

/// SIGTERM or Ctrl-C, or the end of Node, if that has started us: the standard
/// input closes with it.
async fn stop_signal(is_alone: bool) {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("a signal handler");
    let mut int = signal(SignalKind::interrupt()).expect("a signal handler");
    let mut input = tokio::io::stdin();
    let left = async {
        if is_alone {
            pending::<()>().await;
        }
        while input.read(&mut [0; 64]).await.is_ok_and(|n| n > 0) {}
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
        () = left => {}
    }
}
