//! Starting, running and stopping the whole.

use crate::bus;
use crate::common::{Common, Timing, ToShard};
use crate::config::Config;
use zk_core::db::{self, Db, Query};
use crate::feed::Feed;
use crate::guilds::{Guilds, Position};
use crate::health::Step;
use zk_core::{log, random};
use zk_core::redis::{self, Address, Commands, Redis};
use crate::{person, presence, receipts, refresh};
use crate::shard::Shard;
use zk_core::time::{ticks_ms, unix_ms};
use std::io::{Read as _, Write as _};
use std::net::{SocketAddr, TcpListener};
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::LocalSet;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tokio_postgres::types::Type;

/// Sockets that aren't clients: the database, Redis, the listeners, the log.
const OTHER_FILES: usize = 512;
const STATS: &str = "zekktris:gateway:stats";
/// The whole stop takes no longer.
const STOP: Duration = Duration::from_secs(25);

/// People who read as present, a page at a time.
const PRESENT: Query = Query {
    name: "present",
    sql: "SELECT id FROM users WHERE status IN ('online', 'idle', 'dnd') AND id > $1 ORDER BY id LIMIT 500",
};
const AUTOMATIC: Query = Query { name: "automatic away", sql: "SELECT id FROM users WHERE chosen_status_auto" };
const ALL_IN_VOICE: Query = Query {
    name: "everyone in voice",
    sql: "SELECT user_id FROM voice_states UNION SELECT user_id FROM stage_participants",
};

/// The exit code.
pub fn run() -> i32 {
    let (config, timing) = match read_config() {
        Ok(read) => read,
        Err(problems) => {
            let lines: String = problems.iter().map(|p| format!("  - {p}\n")).collect();
            eprint!("✗ Invalid environment configuration:\n{lines}");
            return 1;
        }
    };
    log::set_level(config.log_level);
    let files = raise_open_files();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    runtime.block_on(serve(config, timing, files))
}

fn read_config() -> Result<(Config, Timing), Vec<String>> {
    let get = |name: &str| std::env::var(name).ok();
    Ok((Config::read(get)?, test_timing(get)?))
}

/// Tests can't wait a minute for each grace to end. Nothing else may shorten
/// them.
fn test_timing(get: impl Fn(&str) -> Option<String>) -> Result<Timing, Vec<String>> {
    let mut t = Timing::default();
    if get("ZK_GW_TEST").as_deref() != Some("1") {
        return Ok(t);
    }
    if get("NODE_ENV").as_deref() == Some("production") {
        return Err(vec!["ZK_GW_TEST: not in production".into()]);
    }
    for (name, field) in [
        ("ZK_GW_TEST_CLOSE_GRACE_MS", &mut t.close_grace_ms),
        ("ZK_GW_TEST_VOICE_GRACE_MS", &mut t.voice_grace_ms),
        ("ZK_GW_TEST_RESUME_WINDOW_MS", &mut t.resume_window_ms),
        ("ZK_GW_TEST_BOOT_GRACE_MS", &mut t.boot_grace_ms),
        ("ZK_GW_TEST_RECHECK_MS", &mut t.recheck_ms),
    ] {
        if let Some(ms) = get(name) {
            *field = ms.parse().map_err(|_| vec![format!("{name}: must be a whole number")])?;
        }
    }
    Ok(t)
}

/// One client is one open file, and Docker starts programs with a limit of
/// about a thousand that they may raise themselves.
fn raise_open_files() -> usize {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};
    let limit = getrlimit(Resource::Nofile);
    let most = limit.maximum.unwrap_or(1 << 20).min(1 << 20);
    let _ = setrlimit(Resource::Nofile, Rlimit { current: Some(most), maximum: limit.maximum });
    getrlimit(Resource::Nofile).current.unwrap_or(1 << 20) as usize
}

async fn serve(config: Config, timing: Timing, files: usize) -> i32 {
    let (db_address, redis_address) = match (db::address(&config.database_url, "zekktris-gateway"), Address::parse(&config.redis_url)) {
        (Ok(d), Ok(r)) => (d, r),
        (d, r) => {
            let problem = |name: &str, e: Option<&str>| e.map_or(String::new(), |e| format!("  - {name}: {e}\n"));
            let lines = problem("DATABASE_URL", d.err()) + &problem("REDIS_URL", r.err());
            eprint!("✗ Invalid environment configuration:\n{lines}");
            return 1;
        }
    };
    let me = random::uuid();
    let position = Arc::new(Position::default());
    // Two connections of their own for permissions: a storm of sign-ins must
    // not hold those up.
    let guilds = Guilds::start(Db::start(&db_address, 2), position.clone());
    let database = Db::start(&db_address, config.db_pool_max - 2);
    let commands = Redis::start(redis_address.clone());
    let most_connections = match config.max_connections {
        0 => files.saturating_sub(OTHER_FILES),
        n => n.min(files.saturating_sub(OTHER_FILES)),
    };
    let shards = match config.shards {
        0 => std::thread::available_parallelism().map_or(1, |n| n.get()).min(4),
        n => n,
    };
    log!(Info, "gateway build", version = env!("CARGO_PKG_VERSION"), instance = me.as_str());
    let all = Arc::new(Common::new(config, timing, me, database, commands, guilds, position, most_connections));

    // Health questions are answered from the start, clients only at the end.
    let listeners: Result<Vec<TcpListener>, _> = all.config.ports.iter().map(|p| listen(&all, *p)).collect();
    let listeners = match listeners {
        Ok(l) => l,
        Err(e) => {
            log!(Error, "cannot listen", err = e.to_string());
            return 1;
        }
    };
    let (senders, inboxes): (Vec<_>, Vec<_>) = (0..shards).map(|_| mpsc::unbounded_channel()).unzip();
    all.set_shards(senders);
    let threads: Vec<_> = inboxes
        .into_iter()
        .enumerate()
        .map(|(index, inbox)| {
            let all = all.clone();
            let listeners: Vec<TcpListener> = listeners.iter().map(|l| l.try_clone().expect("another handle")).collect();
            std::thread::Builder::new()
                .name(format!("shard-{index}"))
                .spawn(move || shard_thread(index, all, listeners, inbox))
                .expect("a thread")
        })
        .collect();
    drop(listeners);

    let stop = stop_signal();
    tokio::pin!(stop);
    let started = tokio::select! {
        ok = start_up(&all, redis_address) => ok,
        () = &mut stop => true,
    };
    if !started {
        return 1;
    }
    if !all.is_stopping() && all.health.is_running() {
        log!(
            Info,
            "server listening",
            ports = format!("{:?}", all.config.ports),
            threads = shards,
            openFiles = files,
            maxConnections = most_connections
        );
        tokio::spawn(background(all.clone()));
        stop.await;
    }
    log!(Info, "received SIGTERM, shutting down");
    all.stopping.store(true, Relaxed);
    all.health.at(Step::Stopping);
    all.to_all(|| ToShard::Stop);
    let stopped = timeout(STOP, async {
        while threads.iter().any(|t| !t.is_finished()) {
            sleep(Duration::from_millis(20)).await;
        }
        all.goodbye().await;
        let _ = all.redis.ask(&["HDEL", STATS, &all.me], Duration::from_secs(1)).await;
    });
    if stopped.await.is_err() {
        log!(Error, "shutdown drain deadline exceeded — forcing exit");
        return 1;
    }
    log!(Info, "shutdown complete");
    0
}

fn listen(all: &Common, port: u16) -> std::io::Result<TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let address = SocketAddr::new(all.config.host, port);
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, Some(Protocol::TCP))?;
    socket.set_reuse_address(true)?;
    socket.bind(&address.into())?;
    // After a restart everyone connects within half a second.
    socket.listen(4096)?;
    socket.set_nonblocking(true)?;
    Ok(socket.into())
}

fn shard_thread(index: usize, all: Arc<Common>, listeners: Vec<TcpListener>, inbox: mpsc::UnboundedReceiver<ToShard>) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    LocalSet::new().block_on(&runtime, async move {
        let shard = Shard::new(index, all);
        for listener in listeners {
            let listener = tokio::net::TcpListener::from_std(listener).expect("a listening socket");
            tokio::task::spawn_local(shard.clone().accept(listener));
        }
        shard.run(inbox).await;
    });
}

/// SIGTERM from Docker, or Ctrl-C.
async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("a signal handler");
    let mut int = signal(SignalKind::interrupt()).expect("a signal handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
}

/// Everything that has to be there before clients are let in. False: give up
/// and let Docker start us again.
async fn start_up(all: &Arc<Common>, redis_address: Address) -> bool {
    // After a reboot containers start in any order.
    let until = ticks_ms() + 60_000;
    while all.db.rows(&Query { name: "hello", sql: "SELECT 1" }, &[]).await.is_err() {
        if ticks_ms() > until {
            log!(Error, "the database can't be reached");
            return false;
        }
        sleep(Duration::from_secs(1)).await;
    }
    all.health.database.store(true, Relaxed);
    // Before the first message is needed, and before anyone is let in: what
    // is published from now on is not missed.
    let mut feed = Feed::new(all.clone(), all.health.bus.clone());
    let (heard, mut hearing) = mpsc::unbounded_channel();
    tokio::spawn(redis::listen(redis_address, bus::CHANNEL, move |h| _ = heard.send(h)));
    tokio::spawn(async move {
        let mut check = interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                Some(h) = hearing.recv() => feed.hear(h),
                _ = check.tick() => feed.check(),
            }
        }
    });
    // The API brings the database up to date. An update may start us first.
    all.health.at(Step::Schema);
    let until = ticks_ms() + 5 * 60_000;
    while let Err(e) = check_schema(all).await {
        if ticks_ms() > until {
            log!(Error, "the database is not the one this version needs", err = e.to_string());
            return false;
        }
        sleep(Duration::from_secs(2)).await;
    }
    all.health.at(Step::Starting);
    while !(all.health.bus.load(Relaxed) && all.redis.is_up()) {
        sleep(Duration::from_millis(20)).await;
    }
    // Before anyone is let in: whoever comes back is taken off the list.
    let people = all_ids(&all.db, &ALL_IN_VOICE).await;
    log!(Info, "gateway: people in voice at the start", count = people.len());
    all.to_all(|| ToShard::InVoice(people.clone()));
    let people = all_ids(&all.db, &AUTOMATIC).await;
    all.to_all(|| ToShard::Recheck(people.clone()));
    all.health.at(Step::Running);
    true
}

/// Asks until there is an answer: nobody would look for these people later.
async fn all_ids(db: &Db, query: &Query) -> Arc<[i64]> {
    loop {
        if let Ok(rows) = db.rows(query, &[]).await {
            return rows.iter().map(|r| r.get(0)).collect();
        }
        sleep(Duration::from_secs(1)).await;
    }
}

/// Run every statement there is, on nobody. That fails if a table or a column
/// is missing, or if this account may not use them.
async fn check_schema(all: &Common) -> Result<(), db::Failed> {
    all.guilds.get(&[0]).await?;
    person::check(&all.db).await?;
    presence::check(&all.db).await?;
    refresh::check(&all.db).await?;
    receipts::check(&all.db).await?;
    all.db.rows(&PRESENT, &[(&i64::MAX, Type::INT8)]).await?;
    all.db.rows(&ALL_IN_VOICE, &[]).await?;
    all.db.rows(&AUTOMATIC, &[]).await.map(drop)
}

/// What happens every so often, for all shards together.
async fn background(all: Arc<Common>) {
    let mut second = interval(Duration::from_secs(1));
    second.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut n = 0u64;
    loop {
        second.tick().await;
        n += 1;
        if n % 15 == 1 {
            let c = &all.counters;
            let (open, users) = (c.connections.load(Relaxed), c.users.load(Relaxed));
            let stats = format!(r#"{{"c":{open},"u":{users},"t":{}}}"#, unix_ms());
            let write = Commands::one(&["HSET", STATS, &all.me, &stats]).and(&["PEXPIRE", STATS, "90000"]);
            drop(all.redis.send(write, Duration::ZERO));
        }
        // Not in the first minute: the people this one's predecessor had are
        // still on their way back.
        if n.is_multiple_of(30) && ticks_ms() >= all.timing.boot_grace_ms {
            tokio::spawn(find_present(all.clone()));
        }
        if n.is_multiple_of(60) {
            all.to_all(|| ToShard::CheckSignIns);
            let c = &all.counters;
            log!(
                Info,
                "gateway: running",
                sockets = c.connections.load(Relaxed).unsigned_abs(),
                users = c.users.load(Relaxed).unsigned_abs(),
                eventsIn = c.events_in.load(Relaxed)
            );
        }
    }
}

async fn find_present(all: Arc<Common>) {
    let mut after = 0i64;
    loop {
        let Ok(rows) = all.db.rows(&PRESENT, &[(&after, Type::INT8)]).await else { return };
        let people: Arc<[i64]> = rows.iter().map(|r| r.get(0)).collect();
        let Some(last) = people.last() else { return };
        after = *last;
        all.to_all(|| ToShard::Sweep(people.clone()));
        if people.len() < 500 {
            return;
        }
    }
}

/// For Docker: whether the server in this container is ready.
pub fn healthcheck() -> bool {
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4000);
    let ask = || -> std::io::Result<String> {
        let address = SocketAddr::from(([127, 0, 0, 1], port));
        let patience = Duration::from_secs(2);
        let mut stream = std::net::TcpStream::connect_timeout(&address, patience)?;
        stream.set_read_timeout(Some(patience))?;
        stream.write_all(b"GET /health/ready HTTP/1.1\r\nHost: localhost\r\n\r\n")?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer)?;
        Ok(answer)
    };
    ask().is_ok_and(|a| a.starts_with("HTTP/1.1 200 "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn asks_again_when_the_database_fails() {
        let Some(config) = db::for_tests() else { return };
        // Divides by zero while the connection is new.
        let sql = "SELECT 7 / (clock_timestamp() > backend_start + interval '0.5 seconds')::int::int8 \
                   FROM pg_stat_activity WHERE pid = pg_backend_pid()";
        let found = all_ids(&Db::start(&config, 1), &Query { name: "later", sql }).await;
        assert_eq!(found[..], [7]);
    }
}
