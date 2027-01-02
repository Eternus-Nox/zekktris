//! A Redis client with only what our programs need.
//!
//! One connection carries every command, in the order [`Redis::send`] was
//! called: the counts behind the online status rely on that. While it is down
//! a command fails at once. Nothing is queued for later and nothing is ever
//! sent twice, so what arrives is either current or missing, never old.
//! A second connection listens to the event bus ([`listen`]).

use crate::time::ticks_ms;
use bytes::{Buf as _, BytesMut};
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, MissedTickBehavior, interval, sleep, timeout};

/// No answer to anything for this long, and the connection is replaced.
const SILENT: Duration = Duration::from_secs(5);
const CONNECT: Duration = Duration::from_secs(3);
/// The longest reply that makes sense here; more is not Redis talking.
const LONGEST: usize = 64 * 1024 * 1024;

// ── The protocol (RESP2) ────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reply {
    Simple(String),
    Error(String),
    Int(i64),
    Bulk(Vec<u8>),
    Nil,
    Array(Vec<Reply>),
}

impl Reply {
    pub fn int(&self) -> Option<i64> {
        if let Reply::Int(n) = self { Some(*n) } else { None }
    }
    pub fn array(self) -> Option<Vec<Reply>> {
        if let Reply::Array(a) = self { Some(a) } else { None }
    }
    pub fn text(self) -> Option<String> {
        match self {
            Reply::Bulk(b) => String::from_utf8(b).ok(),
            Reply::Simple(s) => Some(s),
            _ => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Malformed;

/// The reply at the front of `buf` and how long it is. `None` while it isn't
/// all there.
fn parse(buf: &[u8], depth: usize) -> Result<Option<(Reply, usize)>, Malformed> {
    let Some(end) = buf.windows(2).position(|w| w == b"\r\n") else {
        return if buf.len() > 64 * 1024 { Err(Malformed) } else { Ok(None) };
    };
    let [kind, line @ ..] = &buf[..end] else {
        return Err(Malformed);
    };
    let line = std::str::from_utf8(line).map_err(|_| Malformed)?;
    let mut used = end + 2;
    let number = || line.parse::<i64>().map_err(|_| Malformed);
    // -1 stands for "nothing".
    let length = || match number()? {
        -1 => Ok(None),
        n => usize::try_from(n).ok().filter(|n| *n <= LONGEST).map(Some).ok_or(Malformed),
    };
    let reply = match kind {
        b'+' => Reply::Simple(line.to_owned()),
        b'-' => Reply::Error(line.to_owned()),
        b':' => Reply::Int(number()?),
        b'$' => match length()? {
            None => Reply::Nil,
            Some(n) => {
                let Some(whole) = buf.get(used..used + n + 2) else {
                    return Ok(None);
                };
                let Some(text) = whole.strip_suffix(b"\r\n") else {
                    return Err(Malformed);
                };
                used += n + 2;
                Reply::Bulk(text.to_vec())
            }
        },
        b'*' => match length()? {
            None => Reply::Nil,
            Some(_) if depth == 0 => return Err(Malformed),
            Some(n) => {
                let mut items = Vec::with_capacity(n.min(1024));
                for _ in 0..n {
                    let Some((item, len)) = parse(&buf[used..], depth - 1)? else {
                        return Ok(None);
                    };
                    items.push(item);
                    used += len;
                }
                Reply::Array(items)
            }
        },
        _ => return Err(Malformed),
    };
    Ok(Some((reply, used)))
}

/// Commands that go out together.
#[derive(Default)]
pub struct Commands {
    bytes: Vec<u8>,
    count: usize,
}

impl Commands {
    pub fn one(args: &[&str]) -> Commands {
        Commands::default().and(args)
    }

    #[must_use]
    pub fn and(mut self, args: &[&str]) -> Commands {
        self.push(args);
        self
    }

    pub fn push(&mut self, args: &[&str]) {
        self.bytes.extend_from_slice(format!("*{}\r\n", args.len()).as_bytes());
        for a in args {
            self.bytes.extend_from_slice(format!("${}\r\n", a.len()).as_bytes());
            self.bytes.extend_from_slice(a.as_bytes());
            self.bytes.extend_from_slice(b"\r\n");
        }
        self.count += 1;
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }
}

// ── Where it is ─────────────────────────────────────────────────────────────

/// `redis://[[user]:password@]host[:port][/database]`
#[derive(Clone)]
pub struct Address {
    host: String,
    port: u16,
    /// What to say first: AUTH, SELECT.
    greeting: Vec<Vec<String>>,
}

impl Address {
    pub fn parse(url: &str) -> Result<Address, &'static str> {
        if url.starts_with("rediss://") {
            return Err("Redis over TLS (rediss://) is not supported");
        }
        let rest = url.strip_prefix("redis://").ok_or("must start with redis://")?;
        let rest = rest.split(['?', '#']).next().unwrap_or_default();
        let (rest, database) = rest.split_once('/').unwrap_or((rest, ""));
        let (login, at) = rest.rsplit_once('@').map_or((None, rest), |(l, h)| (Some(l), h));
        let (host, port) = match at.strip_prefix('[').and_then(|h| h.split_once(']')) {
            Some((v6, port)) => (v6, port.strip_prefix(':')),
            None => at.rsplit_once(':').map_or((at, None), |(h, p)| (h, Some(p))),
        };
        let port = port.map_or(Ok(6379), str::parse).map_err(|_| "the port is not a number")?;
        if host.is_empty() {
            return Err("no host in it");
        }
        let mut greeting = Vec::new();
        if let Some(login) = login {
            let (user, password) = login.split_once(':').unwrap_or(("", login));
            let mut auth = vec!["AUTH".to_owned()];
            if !user.is_empty() {
                auth.push(unescape(user).ok_or("the user name is not encoded right")?);
            }
            auth.push(unescape(password).ok_or("the password is not encoded right")?);
            greeting.push(auth);
        }
        if !database.is_empty() && database != "0" {
            database.parse::<u32>().map_err(|_| "the database is not a number")?;
            greeting.push(vec!["SELECT".into(), database.into()]);
        }
        Ok(Address { host: host.to_owned(), port, greeting })
    }

    /// Without the password.
    pub fn place(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }

    /// One try: whether it is there, takes the password and answers.
    pub async fn ask(&self) -> Result<(), String> {
        let greeting = [&self.greeting[..], &[vec!["PING".to_owned()]]].concat();
        Address { greeting, ..self.clone() }.open().await.map(drop)
    }

    async fn open(&self) -> Result<TcpStream, String> {
        let opening = async {
            let mut stream = TcpStream::connect((self.host.as_str(), self.port)).await.map_err(|e| e.to_string())?;
            stream.set_nodelay(true).map_err(|e| e.to_string())?;
            for command in &self.greeting {
                let args: Vec<&str> = command.iter().map(String::as_str).collect();
                stream.write_all(&Commands::one(&args).bytes).await.map_err(|e| e.to_string())?;
                // One at a time and nothing else under way, so a small buffer
                // of its own is enough.
                let mut buf = BytesMut::new();
                loop {
                    match parse(&buf, 1).map_err(|_| "not a Redis server")? {
                        Some((Reply::Error(e), _)) => return Err(format!("{} refused: {e}", command[0])),
                        Some(_) => break,
                        None if stream.read_buf(&mut buf).await.map_err(|e| e.to_string())? == 0 => {
                            return Err("closed the connection".into());
                        }
                        None => {}
                    }
                }
            }
            Ok(stream)
        };
        timeout(CONNECT, opening).await.unwrap_or_else(|_| Err("no answer".into()))
    }
}

fn unescape(text: &str) -> Option<String> {
    let mut out = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let [b, tail @ ..] = rest {
        rest = tail;
        if *b != b'%' {
            out.push(*b);
            continue;
        }
        let hex = std::str::from_utf8(tail.get(..2)?).ok()?;
        out.push(u8::from_str_radix(hex, 16).ok()?);
        rest = &tail[2..];
    }
    String::from_utf8(out).ok()
}

/// How long to wait before each new try.
struct Backoff(Duration);
impl Backoff {
    const FIRST: Duration = Duration::from_millis(50);
    fn next(&mut self) -> Duration {
        let now = self.0;
        self.0 = (now * 2).min(Duration::from_secs(2));
        now
    }
}

// ── Commands ────────────────────────────────────────────────────────────────

/// It didn't work, and whether Redis ran the command is unknown.
#[derive(Debug, PartialEq, Eq)]
pub struct Failed;

struct Job {
    commands: Commands,
    answers: Vec<Reply>,
    done: oneshot::Sender<Vec<Reply>>,
}

#[derive(Clone)]
pub struct Redis {
    jobs: mpsc::UnboundedSender<Job>,
    /// Since when, on our own clock. 0: it isn't.
    up: Arc<AtomicU64>,
}

impl Redis {
    /// Keeps a connection open from here on, on the current runtime.
    pub fn start(address: Address) -> Redis {
        let (jobs, queue) = mpsc::unbounded_channel();
        let up = Arc::new(AtomicU64::new(0));
        tokio::spawn(keep(address, queue, up.clone()));
        Redis { jobs, up }
    }

    pub fn is_up(&self) -> bool {
        self.up.load(Ordering::Relaxed) > 0
    }

    /// For so long by now. `None`: it isn't.
    pub fn up_for(&self) -> Option<Duration> {
        let since = self.up.load(Ordering::Relaxed);
        (since > 0).then(|| Duration::from_millis(ticks_ms().saturating_sub(since)))
    }

    /// Queue commands, now, and wait up to `patience` for all their answers.
    /// An error Redis answers with is a [`Reply::Error`] in its place.
    pub fn send(&self, commands: Commands, patience: Duration) -> impl Future<Output = Result<Vec<Reply>, Failed>> + use<> {
        let (done, answers) = oneshot::channel();
        if self.is_up() {
            let answers = Vec::with_capacity(commands.count);
            let _ = self.jobs.send(Job { commands, answers, done });
        }
        async move { timeout(patience, answers).await.map_err(|_| Failed)?.map_err(|_| Failed) }
    }

    /// One command. An error from Redis is a failure too.
    pub fn ask(&self, args: &[&str], patience: Duration) -> impl Future<Output = Result<Reply, Failed>> + use<> {
        let answers = self.send(Commands::one(args), patience);
        async move {
            match answers.await?.pop() {
                None | Some(Reply::Error(_)) => Err(Failed),
                Some(reply) => Ok(reply),
            }
        }
    }

    /// What a hash holds, by field. Empty if there is none.
    pub async fn hash(&self, key: &str, patience: Duration) -> Result<Vec<(String, String)>, Failed> {
        let all = self.ask(&["HGETALL", key], patience).await?.array().ok_or(Failed)?;
        let texts: Vec<String> = all.into_iter().map(Reply::text).collect::<Option<_>>().ok_or(Failed)?;
        let mut texts = texts.into_iter();
        Ok(std::iter::from_fn(|| texts.next().zip(texts.next())).collect())
    }
}

async fn keep(address: Address, mut queue: mpsc::UnboundedReceiver<Job>, up: Arc<AtomicU64>) {
    let mut backoff = Backoff(Backoff::FIRST);
    let mut told = false;
    loop {
        let why = match address.open().await {
            Ok(stream) => {
                if told {
                    log!(Info, "redis: connected again");
                    told = false;
                }
                backoff = Backoff(Backoff::FIRST);
                up.store(ticks_ms().max(1), Ordering::Relaxed);
                let why = talk(stream, &mut queue).await;
                up.store(0, Ordering::Relaxed);
                why
            }
            Err(e) => e,
        };
        if !told {
            log!(Warn, "redis: connection lost", err = why);
            told = true;
        }
        // What was asked just before it went down fails now.
        let wait = sleep(backoff.next());
        tokio::pin!(wait);
        loop {
            tokio::select! {
                () = &mut wait => break,
                job = queue.recv() => if job.is_none() { return },
            }
        }
    }
}

/// Serve the queue over one connection until it fails. Why it did.
async fn talk(mut stream: TcpStream, queue: &mut mpsc::UnboundedReceiver<Job>) -> String {
    let (mut read, mut write) = stream.split();
    let mut out = BytesMut::new();
    let mut buf = BytesMut::new();
    let mut under_way: VecDeque<Job> = VecDeque::new();
    let mut heard = Instant::now();
    let mut check = interval(Duration::from_secs(1));
    check.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            job = queue.recv() => {
                let Some(job) = job else { return "stopped".into() };
                if under_way.is_empty() {
                    heard = Instant::now(); // the silence before doesn't count
                }
                out.extend_from_slice(&job.commands.bytes);
                under_way.push_back(job);
            }
            sent = write.write_buf(&mut out), if out.has_remaining() => match sent {
                Ok(0) => return "closed the connection".into(),
                Ok(_) => {}
                Err(e) => return e.to_string(),
            },
            got = read.read_buf(&mut buf) => {
                match got {
                    Ok(0) => return "closed the connection".into(),
                    Ok(_) => heard = Instant::now(),
                    Err(e) => return e.to_string(),
                }
                loop {
                    let (reply, used) = match parse(&buf, 8) {
                        Ok(Some(r)) => r,
                        Ok(None) => break,
                        Err(Malformed) => return "not a Redis answer".into(),
                    };
                    buf.advance(used);
                    let Some(job) = under_way.front_mut() else { return "an answer to nothing".into() };
                    job.answers.push(reply);
                    if job.answers.len() == job.commands.count {
                        let job = under_way.pop_front().expect("just seen");
                        let _ = job.done.send(job.answers); // whoever asked may have given up
                    }
                }
            }
            _ = check.tick() => {
                if under_way.is_empty() && heard.elapsed() > SILENT * 2 {
                    // Find out about a dead line before someone needs it.
                    let (done, _) = oneshot::channel();
                    let ping = Job { commands: Commands::one(&["PING"]), answers: Vec::new(), done };
                    out.extend_from_slice(&ping.commands.bytes);
                    under_way.push_back(ping);
                    heard = Instant::now();
                } else if !under_way.is_empty() && heard.elapsed() > SILENT {
                    return "no answer".into();
                }
            }
        }
    }
}

// ── The event bus ───────────────────────────────────────────────────────────

#[derive(Debug, PartialEq, Eq)]
pub enum Heard {
    /// Subscribed: from here on nothing published is missed, until `Down`.
    Up,
    Message(String),
    Down,
}

/// Listen to `channel` for good, across lost connections. `hear` must not
/// take long: Redis hangs up on a listener that falls too far behind.
pub async fn listen(address: Address, channel: &str, mut hear: impl FnMut(Heard)) {
    let mut backoff = Backoff(Backoff::FIRST);
    let mut told = false;
    loop {
        let why = match address.open().await {
            Err(e) => e,
            Ok(stream) => {
                let mut up = false;
                let why = subscribed(stream, channel, |h| {
                    up |= h == Heard::Up;
                    hear(h);
                })
                .await;
                if up {
                    hear(Heard::Down);
                    backoff = Backoff(Backoff::FIRST);
                    told = false;
                }
                why
            }
        };
        if !told {
            log!(Warn, "gateway: redis lost", err = why);
            told = true;
        }
        sleep(backoff.next()).await;
    }
}

async fn subscribed(mut stream: TcpStream, channel: &str, mut hear: impl FnMut(Heard)) -> String {
    let (mut read, mut write) = stream.split();
    if let Err(e) = write.write_all(&Commands::one(&["SUBSCRIBE", channel]).bytes).await {
        return e.to_string();
    }
    let ping = Commands::one(&["PING"]).bytes;
    let mut buf = BytesMut::with_capacity(64 * 1024);
    let mut heard = Instant::now();
    let mut check = interval(SILENT);
    check.set_missed_tick_behavior(MissedTickBehavior::Delay);
    check.tick().await; // the first is at once
    loop {
        tokio::select! {
            got = read.read_buf(&mut buf) => match got {
                Ok(0) => return "closed the connection".into(),
                Ok(_) => heard = Instant::now(),
                Err(e) => return e.to_string(),
            },
            _ = check.tick() => {
                if heard.elapsed() > SILENT * 2 {
                    return "no answer".into();
                }
                // A few bytes at most every five seconds: they fit, or the
                // line is dead and that shows above.
                if let Err(e) = write.write_all(&ping).await {
                    return e.to_string();
                }
            }
        }
        loop {
            let (reply, used) = match parse(&buf, 2) {
                Ok(Some(r)) => r,
                Ok(None) => break,
                Err(Malformed) => return "not a Redis answer".into(),
            };
            buf.advance(used);
            let Reply::Array(parts) = reply else {
                if let Reply::Error(e) = reply {
                    return e;
                }
                continue; // the answer to a ping, as older versions give it
            };
            let mut parts = parts.into_iter();
            match (parts.next().and_then(Reply::text).as_deref(), parts.next().and_then(Reply::text), parts.next()) {
                (Some("message"), Some(on), Some(Reply::Bulk(text))) if on == channel => {
                    match String::from_utf8(text) {
                        Ok(text) => hear(Heard::Message(text)),
                        // The API writes nothing but UTF-8.
                        Err(_) => log!(Error, "gateway: a bus message is not text"),
                    }
                }
                (Some("subscribe"), Some(on), _) if on == channel => hear(Heard::Up),
                _ => {} // a pong
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use tokio::net::TcpListener;

    const PATIENCE: Duration = Duration::from_millis(400);

    #[test]
    fn reads_every_kind_of_reply_however_it_is_cut() {
        let wire = b"*5\r\n+OK\r\n-ERR no\r\n:-7\r\n$5\r\na\r\nbc\r\n*2\r\n$-1\r\n*-1\r\n:1\r\n";
        let whole = Reply::Array(vec![
            Reply::Simple("OK".into()),
            Reply::Error("ERR no".into()),
            Reply::Int(-7),
            Reply::Bulk(b"a\r\nbc".to_vec()),
            Reply::Array(vec![Reply::Nil, Reply::Nil]),
        ]);
        let len = wire.len() - 4;
        for cut in 0..len {
            assert_eq!(parse(&wire[..cut], 8), Ok(None), "{cut}");
        }
        assert_eq!(parse(wire, 8), Ok(Some((whole, len))));
        assert_eq!(parse(&wire[len..], 8), Ok(Some((Reply::Int(1), 4))));
        for bad in [&b"?\r\n"[..], b"\r\n", b":x\r\n", b"$-2\r\n", b"$3\r\nabcd\r\n", b"$99999999999\r\n", b"*1\r\n*1\r\n*1\r\n:1\r\n"] {
            assert_eq!(parse(bad, 2), Err(Malformed), "{}", bad.escape_ascii());
        }
    }

    proptest! {
        #[test]
        fn any_bytes_are_an_answer_or_an_error(bytes in proptest::collection::vec(any::<u8>(), 0..200)) {
            let _ = parse(&bytes, 4);
        }
    }

    #[test]
    fn reads_addresses() {
        let of = |url| Address::parse(url).map(|a| (a.host, a.port, a.greeting.concat().join(" ")));
        assert_eq!(of("redis://cache:6379"), Ok(("cache".into(), 6379, String::new())));
        assert_eq!(of("redis://cache"), Ok(("cache".into(), 6379, String::new())));
        assert_eq!(of("redis://:p%40ss@h:1/0"), Ok(("h".into(), 1, "AUTH p@ss".into())));
        assert_eq!(of("redis://u:p:q@[::1]:7/3"), Ok(("::1".into(), 7, "AUTH u p:q SELECT 3".into())));
        for bad in ["", "http://x", "rediss://x", "redis://", "redis://h:x", "redis://h/x", "redis://:%zz@h"] {
            assert!(Address::parse(bad).is_err(), "{bad}");
        }
    }

    /// A server that plays each script on one connection after the other:
    /// what to wait for, what to answer (nothing: hang up).
    async fn scripted(scripts: Vec<Vec<(&'static str, &'static [u8])>>) -> (Address, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = Address::parse(&format!("redis://{}", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move {
            for script in scripts {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut got = BytesMut::new();
                'talk: for (want, answer) in script {
                    while !String::from_utf8_lossy(&got).contains(want) {
                        if s.read_buf(&mut got).await.unwrap_or(0) == 0 {
                            break 'talk;
                        }
                    }
                    got.clear();
                    if answer.is_empty() {
                        break;
                    }
                    s.write_all(answer).await.unwrap();
                }
            }
        });
        (address, server)
    }

    async fn until_up(r: &Redis) {
        while !r.is_up() {
            sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test]
    async fn answers_go_to_who_asked_and_a_lost_connection_fails_them() {
        let (address, _server) = scripted(vec![
            vec![("b\r\n", b"+A\r\n:2\r\n-ERR x\r\n"), ("lost", b"")],
            vec![("PING", b"+PONG\r\n"), ("never", b"+late\r\n")],
        ])
        .await;
        let r = Redis::start(address);
        // Not up yet: fails at once instead of waiting its turn.
        let t = Instant::now();
        assert_eq!(r.ask(&["GET", "x"], Duration::from_secs(9)).await, Err(Failed));
        assert!(t.elapsed() < Duration::from_secs(1) && r.up_for().is_none());
        until_up(&r).await;
        sleep(Duration::from_millis(50)).await;
        assert!(r.up_for().unwrap() >= Duration::from_millis(40));
        let two = r.send(Commands::one(&["A", "1"]).and(&["B", "2"]), PATIENCE);
        let bad = r.ask(&["C", "b"], PATIENCE);
        assert_eq!(two.await, Ok(vec![Reply::Simple("A".into()), Reply::Int(2)]));
        assert_eq!(bad.await, Err(Failed));
        assert_eq!(r.ask(&["GET", "lost"], Duration::from_secs(9)).await, Err(Failed));
        sleep(Duration::from_millis(20)).await;
        until_up(&r).await;
        assert!(r.up_for().unwrap() < Duration::from_millis(40), "another connection");
        // The one that got no answer was not sent again.
        assert_eq!(r.ask(&["PING"], PATIENCE).await, Ok(Reply::Simple("PONG".into())));
        // Too late is a failure, and its answer goes to nobody else.
        let slow = r.ask(&["GET", "slow"], Duration::from_millis(30)).await;
        assert_eq!(slow, Err(Failed));
        assert_eq!(r.ask(&["GET", "never"], PATIENCE).await, Err(Failed));
    }

    #[tokio::test]
    async fn listens_again_after_a_lost_connection_and_says_so() {
        let sub = b"*3\r\n$9\r\nsubscribe\r\n$1\r\nc\r\n:1\r\n*3\r\n$7\r\nmessage\r\n$1\r\nc\r\n$3\r\none\r\n";
        let more = b"*3\r\n$9\r\nsubscribe\r\n$1\r\nc\r\n:1\r\n*3\r\n$7\r\nmessage\r\n$1\r\nx\r\n$2\r\nno\r\n*3\r\n$7\r\nmessage\r\n$1\r\nc\r\n$3\r\ntwo\r\n";
        let (address, _server) =
            scripted(vec![vec![("SUBSCRIBE", sub), ("PING", b"")], vec![("SUBSCRIBE", more), ("PING", b"")]]).await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(async move { listen(address, "c", |h| tx.send(h).unwrap()).await });
        let mut heard = Vec::new();
        for _ in 0..2 {
            heard.extend([rx.recv().await.unwrap(), rx.recv().await.unwrap()]);
            // The clock runs ahead now whenever everyone waits, so the next
            // ping is due at once. Not while it connects: that has a limit.
            tokio::time::pause();
            heard.push(rx.recv().await.unwrap());
            tokio::time::resume();
        }
        let m = |t: &str| Heard::Message(t.into());
        assert_eq!(heard, [Heard::Up, m("one"), Heard::Down, Heard::Up, m("two"), Heard::Down]);
    }
}
