//! What all threads share.
//!
//! Connections are served by a few threads (*shards*). Everything about one
//! person, their sessions, their status and the queue of what happens to
//! them, lives on one shard, so none of it needs a lock. An event goes to
//! every shard, in the same order.

use crate::bus::{Audience, Body, Event};
use zk_core::id::Id;
use crate::config::Config;
use zk_core::db::Db;
use crate::guilds::{Guilds, Position};
use crate::health::Health;
use zk_core::redis::{Commands, Redis};
use crate::shard::Moving;
use zk_core::time::{ticks_ms, unix_ms};
use zk_core::token::Verifier;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::sleep;

pub enum ToShard {
    /// From the bus: the number of the message, and what it says.
    Bus(u64, Arc<Body>),
    /// Made by this process.
    Event(Arc<Event>),
    /// A connection of someone who lives on that shard.
    Move(Box<Moving>),
    /// Messages were missed somewhere up to this number.
    Gap(u64),
    /// People who read as present. Those no process has any more are not.
    Sweep(Arc<[i64]>),
    /// People with an automatic Away from before we started.
    Recheck(Arc<[i64]>),
    /// People who were in voice when we started.
    InVoice(Arc<[i64]>),
    /// Close connections whose sign-in has ended without a signal.
    CheckSignIns,
    Stop,
}

/// How long people are given before something is concluded from their absence.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// One of someone's devices closed.
    pub close_grace_ms: u64,
    /// Their last one did.
    pub voice_grace_ms: u64,
    /// A session waits this long for its client.
    pub resume_window_ms: u64,
    /// This process has just started, and people are still coming back.
    pub boot_grace_ms: u64,
    pub recheck_ms: u64,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            close_grace_ms: 5_000,
            voice_grace_ms: 45_000,
            resume_window_ms: 60_000,
            boot_grace_ms: 60_000,
            recheck_ms: 60_000,
        }
    }
}

/// Numbers for the metrics, the admin page and the log.
#[derive(Default)]
pub struct Counters {
    /// Open sockets, whether or not anyone signed in on them.
    pub connections: AtomicI64,
    pub signed_in: AtomicI64,
    pub users: AtomicI64,
    pub ghosts: AtomicI64,
    pub events_in: AtomicU64,
    pub signals_in: AtomicU64,
    pub frames_out: AtomicU64,
    pub gaps: AtomicU64,
    pub ready: AtomicU64,
    pub resumed: AtomicU64,
    pub refused: AtomicU64,
    pub limited: AtomicU64,
    pub failed: AtomicU64,
    /// Waiting for their turn to sign in.
    pub waiting: AtomicI64,
}

pub struct Common {
    pub config: Config,
    pub timing: Timing,
    /// This process, among those that publish on the bus or count devices. A
    /// new one every start: a process skips its own entry when it adds up
    /// devices, and must not skip what the one before it left.
    pub me: String,
    pub verifier: Verifier,
    pub db: Db,
    pub redis: Redis,
    pub guilds: Guilds,
    pub position: Arc<Position>,
    pub gate: Gate,
    pub counters: Counters,
    pub health: Health,
    pub stopping: AtomicBool,
    pub most_connections: usize,
    /// Events published so far, so other gateways notice when they miss one.
    published: AtomicU64,
    shards: OnceLock<Vec<mpsc::UnboundedSender<ToShard>>>,
}

impl Common {
    #[allow(clippy::too_many_arguments)] // each once, at the start
    pub fn new(
        config: Config,
        timing: Timing,
        me: String,
        db: Db,
        redis: Redis,
        guilds: Guilds,
        position: Arc<Position>,
        most_connections: usize,
    ) -> Common {
        Common {
            verifier: Verifier::new(&config.jwt_secret),
            gate: Gate::new(config.ready_per_second),
            timing,
            me,
            db,
            redis,
            guilds,
            position,
            counters: Counters::default(),
            health: Health::default(),
            stopping: AtomicBool::new(false),
            most_connections,
            published: AtomicU64::new(0),
            shards: OnceLock::new(),
            config,
        }
    }

    pub fn set_shards(&self, shards: Vec<mpsc::UnboundedSender<ToShard>>) {
        assert!(self.shards.set(shards).is_ok(), "set once");
    }

    fn shards(&self) -> &[mpsc::UnboundedSender<ToShard>] {
        self.shards.get().map_or(&[], Vec::as_slice)
    }

    pub fn shard_of(&self, user: i64) -> usize {
        // Ids are times with a counter: mix them, or everyone who signed up
        // in the same millisecond ends up on one shard.
        let mixed = (user as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 32;
        mixed as usize % self.shards().len().max(1)
    }

    pub fn to_shard(&self, shard: usize, what: ToShard) {
        let _ = self.shards()[shard].send(what); // gone only once we stop
    }

    pub fn to_all(&self, what: impl Fn() -> ToShard) {
        for shard in self.shards() {
            let _ = shard.send(what());
        }
    }

    /// An event of our own: to the clients here, and to whatever other process
    /// holds clients.
    pub fn publish(&self, event: Event) {
        let event = Arc::new(event);
        self.publish_here(&event);
        self.publish_elsewhere(&event);
    }

    pub fn publish_here(&self, event: &Arc<Event>) {
        self.to_all(|| ToShard::Event(event.clone()));
    }

    pub fn publish_elsewhere(&self, event: &Event) {
        let number = self.published.fetch_add(1, Ordering::Relaxed) + 1;
        self.put_on_bus(&event.message(&self.me, number));
    }

    /// So that others notice when they have missed our last events.
    pub fn publish_tick(&self) {
        let tick = Event::new("_zk.internal.tick", Audience::User { user_id: Id(0) }, "{}".into());
        self.put_on_bus(&tick.message(&self.me, self.published.load(Ordering::Relaxed)));
    }

    fn put_on_bus(&self, message: &str) {
        // Sent now or not at all; nobody waits for the answer.
        drop(self.redis.send(Commands::one(&["PUBLISH", crate::bus::CHANNEL, message]), Duration::ZERO));
    }

    /// Whether this is within a limit of so many a minute, counted in Redis
    /// together with everyone else who counts it. `Err` says how many seconds
    /// to wait. A Redis that doesn't answer must never lock people out.
    pub async fn within(&self, limit: u64, what: &str, whom: &str) -> Result<(), u64> {
        const MINUTE_MS: i64 = 60_000;
        // The API's script (lib/rateLimit.ts): the window starts with the
        // first hit and doesn't move.
        const SCRIPT: &str = "local c = redis.call('INCR', KEYS[1])\nif c == 1 then\n  redis.call('PEXPIRE', KEYS[1], ARGV[1])\nend\nreturn {c, redis.call('PTTL', KEYS[1])}\n";
        if limit == 0 {
            return Ok(());
        }
        let key = format!("zekktris:ratelimit:{what}:{whom}");
        let answer = self.redis.ask(&["EVAL", SCRIPT, "1", &key, "60000"], Duration::from_secs(1)).await;
        let Some([count, left]) = answer.ok().and_then(zk_core::redis::Reply::array).and_then(|a| {
            let n: Vec<i64> = a.iter().filter_map(zk_core::redis::Reply::int).collect();
            <[i64; 2]>::try_from(n).ok()
        }) else {
            return Ok(());
        };
        if count as u64 <= limit {
            return Ok(());
        }
        let left = if left > 0 { left } else { MINUTE_MS };
        Err((left as u64).div_ceil(1000).max(1))
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Relaxed)
    }
}

/// Lets people sign in at a steady rate. After a restart everyone is back
/// within a second, and every sign-in makes the app ask the API for its lists.
///
/// Whoever has just opened the app goes first. The app loads its lists while
/// it connects, and not again at its first READY, so all that is sent while it
/// waits is missing on screen. One that comes back loads them again and loses
/// nothing. Within the two groups it is first come, first served.
pub struct Gate {
    apart_ms: f64,
    queue: Mutex<Queue>,
}

struct Queue {
    free: usize,
    new: VecDeque<oneshot::Sender<()>>,
    back: VecDeque<oneshot::Sender<()>>,
    /// When the next one may begin.
    next_ms: f64,
}

/// One of the few who are being let in. The next is, once this is dropped.
pub struct Turn<'a>(&'a Gate);

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let mut q = self.0.queue.lock().expect("never poisoned");
        while let Some(next) = q.new.pop_front().or_else(|| q.back.pop_front()) {
            if next.send(()).is_ok() {
                return;
            }
        }
        q.free += 1;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Comes {
    /// With an app that was just opened.
    New,
    /// After its connection was lost.
    Back,
}

impl Gate {
    /// Being loaded at the same time.
    const AT_ONCE: usize = 32;
    /// This much of the rate may come in one go.
    const BURST_MS: f64 = 250.0;

    pub fn new(per_second: u32) -> Gate {
        let queue =
            Queue { free: Self::AT_ONCE, new: VecDeque::new(), back: VecDeque::new(), next_ms: f64::NEG_INFINITY };
        Gate { apart_ms: 1000.0 / f64::from(per_second), queue: Mutex::new(queue) }
    }

    /// Wait for one's turn, to the end: a place given to someone who has
    /// stopped waiting is lost.
    pub async fn turn(&self, who: Comes) -> Turn<'_> {
        let called = {
            let mut q = self.queue.lock().expect("never poisoned");
            if q.free > 0 {
                q.free -= 1;
                None
            } else {
                let (call, called) = oneshot::channel();
                match who {
                    Comes::New => q.new.push_back(call),
                    Comes::Back => q.back.push_back(call),
                }
                Some(called)
            }
        };
        if let Some(called) = called {
            called.await.expect("nobody is forgotten");
        }
        let turn = Turn(self);
        let wait = {
            let mut q = self.queue.lock().expect("never poisoned");
            let now = ticks_ms() as f64;
            q.next_ms = q.next_ms.max(now - Self::BURST_MS) + self.apart_ms;
            q.next_ms - now
        };
        if wait > 0.0 {
            sleep(Duration::from_millis(wait as u64)).await;
        }
        turn
    }
}

/// Text for something random and unguessable: `len` characters that are fine
/// in a URL. (nanoid's alphabet; the length of a session id is 21.)
pub fn random_text(len: usize) -> String {
    const ALPHABET: &[u8; 64] = b"useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).expect("the system's random source");
    bytes.iter().map(|b| char::from(ALPHABET[usize::from(b & 63)])).collect()
}

/// A random UUID (version 4).
pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("the system's random source");
    b[6] = b[6] & 0x0f | 0x40;
    b[8] = b[8] & 0x3f | 0x80;
    let hex: String = b.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// Says something at most once a minute, however often it happens.
#[derive(Default)]
pub struct Rarely(AtomicU64);

impl Rarely {
    pub fn now(&self) -> bool {
        let now = unix_ms();
        let last = self.0.load(Ordering::Relaxed);
        now >= last + 60_000 && self.0.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok()
    }
}

pub fn warn_rarely(rarely: &Rarely, message: &str, err: &str) {
    if rarely.now() {
        log!(Warn, message, err = err);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_ids_that_look_right() {
        let a = random_text(21);
        assert!(a.len() == 21 && a.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
        assert_ne!(a, random_text(21));
        let u = random_uuid();
        let shape: String = u.chars().map(|c| if c.is_ascii_hexdigit() { 'x' } else { c }).collect();
        assert_eq!(shape, "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx");
        assert!(u.as_bytes()[14] == b'4' && b"89ab".contains(&u.as_bytes()[19]));
    }

    #[tokio::test(start_paused = true)]
    async fn the_gate_keeps_a_steady_rate() {
        // The gate reads the real clock, which stands still next to the
        // test's: what it asks us to wait adds up.
        let gate = Gate::new(100);
        let start = tokio::time::Instant::now();
        for _ in 0..20 {
            drop(gate.turn(Comes::New).await);
        }
        assert!(start.elapsed() < Duration::from_millis(50), "a burst goes through");
        for _ in 0..80 {
            drop(gate.turn(Comes::New).await);
        }
        assert!(start.elapsed() > Duration::from_millis(500));
    }

    #[tokio::test(start_paused = true)]
    async fn an_app_that_was_just_opened_goes_first() {
        let gate = Gate::new(1000);
        let mut inside = Vec::new();
        for _ in 0..Gate::AT_ONCE {
            inside.push(gate.turn(Comes::Back).await);
        }
        let order = Mutex::new(Vec::new());
        let come = async |who: Comes, name: u8| {
            let turn = gate.turn(who).await;
            order.lock().unwrap().push(name);
            drop(turn);
        };
        let leave = async {
            tokio::task::yield_now().await;
            // One gives up its place; everyone else waits for that one.
            inside.pop();
        };
        tokio::join!(come(Comes::Back, 1), come(Comes::Back, 2), come(Comes::New, 3), come(Comes::New, 4), leave);
        assert_eq!(*order.lock().unwrap(), [3, 4, 1, 2]);
        drop(inside);
        assert_eq!(gate.queue.lock().unwrap().free, Gate::AT_ONCE);
    }
}
