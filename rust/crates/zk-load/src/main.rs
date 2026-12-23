//! Many people on one gateway: connects them, checks every event they get, and
//! measures how long events take. A development tool; it is not deployed.
//!
//! It reads lines from standard input, one command each, and answers with one
//! line of JSON, so a script can drive it:
//!
//! ```text
//! connect 10000 500        connect up to 10,000 people, 500 a second; ends when all have READY
//! quiet 10                 wait
//! say 10 60                10 events a second to the big server for 60 seconds
//! stall 100                100 clients stop reading
//! drop 1000                1,000 lines are cut and come back with RESUME
//! await 20000 120          until there were 20,000 READYs and RESUMEDs in all, or 120 seconds
//! leave                    everyone goes
//! ```
//!
//! Settings come from the environment: `TARGETS` (host:port, separated by
//! commas), `REDIS` (host:port), `JWT_SECRET`, `PEOPLE` (a file with
//! `user_id sign_in_id` per line), `GUILD`, `CHANNEL`, `THREADS`.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit as _, Mac as _};
use sha2::Sha256;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::BufRead as _;
use std::net::SocketAddr;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt as _;
use tokio::net::{TcpSocket, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::{LocalSet, spawn_local};
use tokio::time::{MissedTickBehavior, interval, sleep, sleep_until};

fn setting(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"))
}

fn now_us() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("after 1970").as_micros() as u64
}

/// Numbers from all threads. Times are in microseconds.
#[derive(Default)]
struct Totals {
    connected: AtomicU64,
    ready: AtomicU64,
    resumed: AtomicU64,
    start_over: AtomicU64,
    frames: AtomicU64,
    bytes: AtomicU64,
    timed: AtomicU64,
    /// Numbers that didn't follow on the last one.
    out_of_order: AtomicU64,
    closed: Mutex<BTreeMap<String, u64>>,
    kinds: Mutex<BTreeMap<String, u64>>,
    /// Published to arrived.
    latency: Mutex<Vec<u32>>,
    /// HELLO to READY.
    sign_in: Mutex<Vec<u32>>,
}

impl Totals {
    fn closed(&self, why: &str) {
        *self.closed.lock().unwrap().entry(why.to_owned()).or_default() += 1;
    }
}

fn percentiles(mut all: Vec<u32>) -> String {
    all.sort_unstable();
    let at = |p: f64| all.get(((all.len() as f64 * p) as usize).min(all.len().saturating_sub(1))).copied().unwrap_or(0);
    let ms = |us: u32| f64::from(us) / 1000.0;
    format!(
        r#"{{"n":{},"p50":{:.2},"p99":{:.2},"max":{:.2}}}"#,
        all.len(),
        ms(at(0.5)),
        ms(at(0.99)),
        ms(all.last().copied().unwrap_or(0))
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Go,
    /// Stop reading.
    Stall,
    /// Cut the line, come back.
    Drop,
    Leave,
}

struct Person {
    user: String,
    sign_in: String,
}

fn token(secret: &str, p: &Person) -> String {
    let now = now_us() / 1_000_000;
    let part = |json: String| URL_SAFE_NO_PAD.encode(json);
    let head = part(r#"{"alg":"HS256","typ":"JWT"}"#.into());
    let body = part(format!(
        r#"{{"sid":"{}","sub":"{}","iat":{now},"exp":{},"iss":"zekktris","aud":"zekktris-web"}}"#,
        p.sign_in,
        p.user,
        now + 7200
    ));
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{head}.{body}").as_bytes());
    format!("{head}.{body}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

/// A client's text frame. The mask is zero: allowed, and nothing to compute.
fn text_frame(text: &str) -> Vec<u8> {
    let n = text.len();
    let mut out = vec![0x81];
    if n < 126 {
        out.push(0x80 | n as u8);
    } else {
        out.push(0x80 | 126);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    }
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(text.as_bytes());
    out
}

thread_local! {
    /// Everyone on a thread reads into the same place.
    static BUF: RefCell<Vec<u8>> = RefCell::new(vec![0; 256 * 1024]);
}

struct Client {
    person: Rc<Person>,
    secret: Rc<str>,
    target: SocketAddr,
    source_port: u16,
    totals: Arc<Totals>,
    session: String,
    seq: u64,
}

enum Ended {
    Left,
    Dropped,
    Closed(String),
}

impl Client {
    async fn open(&self) -> std::io::Result<TcpStream> {
        let socket = TcpSocket::new_v4()?;
        socket.set_reuseaddr(true)?;
        // The system has only 16,000 ports to give away; these are ours.
        socket.bind(SocketAddr::from(([127, 0, 0, 1], self.source_port)))?;
        let mut stream = socket.connect(self.target).await?;
        stream.set_nodelay(true)?;
        stream
            .write_all(
                b"GET /gateway HTTP/1.1\r\nHost: load\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
                  Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nUser-Agent: Mozilla/5.0 load\r\n\r\n",
            )
            .await?;
        Ok(stream)
    }

    async fn live(&mut self, mode: &mut watch::Receiver<Mode>, beat_at: Duration) -> Ended {
        let mut stream = match self.open().await {
            Ok(s) => s,
            Err(e) => return Ended::Closed(format!("connect: {}", e.kind())),
        };
        self.totals.connected.fetch_add(1, Relaxed);
        let mut held: Vec<u8> = Vec::new();
        let mut upgraded = false;
        let mut hello = Instant::now();
        let mut beat = interval(Duration::from_secs(30));
        beat.set_missed_tick_behavior(MissedTickBehavior::Delay);
        beat.reset_after(beat_at);
        loop {
            tokio::select! {
                r = stream.readable(), if *mode.borrow() != Mode::Stall => {
                    if r.is_err() {
                        return Ended::Closed("error".into());
                    }
                }
                _ = beat.tick() => {
                    let beat = text_frame(&format!(r#"{{"op":1,"d":{{"seq":{}}}}}"#, self.seq));
                    if stream.write_all(&beat).await.is_err() {
                        return Ended::Closed("write".into());
                    }
                    continue;
                }
                _ = mode.changed() => {
                    match *mode.borrow() {
                        Mode::Leave => {
                            let _ = stream.set_linger(Some(Duration::ZERO));
                            return Ended::Left;
                        }
                        Mode::Drop => {
                            let _ = stream.set_linger(Some(Duration::ZERO));
                            return Ended::Dropped;
                        }
                        _ => continue,
                    }
                }
            }
            let mut say: Option<String> = None;
            let ended = BUF.with_borrow_mut(|buf| {
                let n = match stream.try_read(buf) {
                    Ok(0) => return Some("cut".to_owned()),
                    Ok(n) => n,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return None,
                    Err(e) => return Some(format!("read: {}", e.kind())),
                };
                self.totals.bytes.fetch_add(n as u64, Relaxed);
                let joined;
                let mut rest: &[u8] = if held.is_empty() {
                    &buf[..n]
                } else {
                    held.extend_from_slice(&buf[..n]);
                    joined = std::mem::take(&mut held);
                    &joined
                };
                if !upgraded {
                    let Some(end) = rest.windows(4).position(|w| w == b"\r\n\r\n") else {
                        held = rest.to_vec();
                        return None;
                    };
                    if !rest.starts_with(b"HTTP/1.1 101") {
                        return Some(String::from_utf8_lossy(&rest[9..12]).into_owned());
                    }
                    (upgraded, rest) = (true, &rest[end + 4..]);
                }
                while let Some((opcode, payload, len)) = frame(rest) {
                    rest = &rest[len..];
                    if opcode == 8 {
                        let code = payload.get(..2).map_or(0, |c| u16::from_be_bytes([c[0], c[1]]));
                        return Some(format!("{code} {}", String::from_utf8_lossy(payload.get(2..).unwrap_or_default())));
                    }
                    if let Some(answer) = self.message(payload, &mut hello) {
                        say = Some(answer);
                    }
                }
                held.extend_from_slice(rest);
                None
            });
            if let Some(why) = ended {
                return Ended::Closed(why);
            }
            if let Some(say) = say
                && stream.write_all(&text_frame(&say)).await.is_err()
            {
                return Ended::Closed("write".into());
            }
        }
    }

    /// What to answer, if anything.
    fn message(&mut self, m: &[u8], hello: &mut Instant) -> Option<String> {
        if m.starts_with(br#"{"op":7"#) {
            *hello = Instant::now();
            let token = token(&self.secret, &self.person);
            return Some(if self.session.is_empty() {
                format!(r#"{{"op":2,"d":{{"token":"{token}","properties":{{"device":"web"}},"presence":{{"active":true}}}}}}"#)
            } else {
                format!(r#"{{"op":4,"d":{{"token":"{token}","session_id":"{}","seq":{},"presence":{{"active":true}}}}}}"#, self.session, self.seq)
            });
        }
        if m.starts_with(br#"{"op":6"#) {
            self.totals.start_over.fetch_add(1, Relaxed);
            self.session.clear();
            self.seq = 0;
            let token = token(&self.secret, &self.person);
            return Some(format!(r#"{{"op":2,"d":{{"token":"{token}","presence":{{"active":true}}}}}}"#));
        }
        let kind = m.strip_prefix(br#"{"op":0,"t":""#)?;
        let kind = &kind[..kind.iter().position(|b| *b == b'"')?];
        let tail = &m[m.len().saturating_sub(26)..];
        let digits = &tail[tail.windows(5).rposition(|w| w == b",\"s\":")? + 5..tail.len() - 1];
        let seq: u64 = std::str::from_utf8(digits).ok()?.parse().ok()?;
        if seq != self.seq + 1 {
            self.totals.out_of_order.fetch_add(1, Relaxed);
        }
        self.seq = seq;
        self.totals.frames.fetch_add(1, Relaxed);
        match kind {
            b"READY" => {
                let id = &m[br#"{"op":0,"t":"READY","d":{"session_id":""#.len()..];
                self.session = String::from_utf8_lossy(&id[..21]).into_owned();
                self.totals.ready.fetch_add(1, Relaxed);
                self.totals.sign_in.lock().unwrap().push(hello.elapsed().as_micros() as u32);
            }
            b"RESUMED" => _ = self.totals.resumed.fetch_add(1, Relaxed),
            b"MESSAGE_CREATE" => {
                const MARK: &[u8] = br#""sent":"#;
                let at = m.windows(MARK.len()).position(|w| w == MARK)? + MARK.len();
                let end = at + m[at..].iter().position(|b| !b.is_ascii_digit())?;
                let sent: u64 = std::str::from_utf8(&m[at..end]).ok()?.parse().ok()?;
                // One in sixteen is enough for a percentile.
                if self.totals.timed.fetch_add(1, Relaxed).is_multiple_of(16) {
                    self.totals.latency.lock().unwrap().push(now_us().saturating_sub(sent) as u32);
                }
            }
            _ => {}
        }
        if !matches!(kind, b"MESSAGE_CREATE" | b"PRESENCE_UPDATE") || seq.is_multiple_of(64) {
            *self.totals.kinds.lock().unwrap().entry(String::from_utf8_lossy(kind).into_owned()).or_default() += 1;
        }
        None
    }
}

/// A server's frame at the front of `buf`.
fn frame(buf: &[u8]) -> Option<(u8, &[u8], usize)> {
    let (first, short) = (*buf.first()?, *buf.get(1)?);
    let (len, at) = match short {
        126 => (usize::from(u16::from_be_bytes([*buf.get(2)?, *buf.get(3)?])), 4),
        127 => (u64::from_be_bytes(buf.get(2..10)?.try_into().ok()?) as usize, 10),
        n => (usize::from(n), 2),
    };
    Some((first & 15, buf.get(at..at + len)?, at + len))
}

/// To a thread: this person connects at that moment.
struct Start {
    person: Person,
    port: u16,
    at: Instant,
    mode: watch::Receiver<Mode>,
}

fn thread(mut starts: mpsc::UnboundedReceiver<Start>, targets: Vec<SocketAddr>, totals: Arc<Totals>) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let secret: Rc<str> = setting("JWT_SECRET").into();
    LocalSet::new().block_on(&runtime, async move {
        while let Some(s) = starts.recv().await {
            let (secret, totals) = (secret.clone(), totals.clone());
            let target = targets[usize::from(s.port / 2) % targets.len()];
            spawn_local(async move {
                sleep_until(s.at.into()).await;
                let source_port = s.port;
                let mut mode = s.mode;
                let mut c = Client { person: Rc::new(s.person), secret, target, source_port, totals, session: String::new(), seq: 0 };
                loop {
                    let beat_at = Duration::from_millis(u64::from(s.port) * 7 % 30_000);
                    match c.live(&mut mode, beat_at).await {
                        Ended::Left => return,
                        Ended::Dropped => {
                            c.source_port ^= 1;
                            sleep(Duration::from_millis(1000 + u64::from(s.port) % 500)).await;
                        }
                        Ended::Closed(why) => {
                            // The system may keep the one just used for a while.
                            c.source_port ^= 1;
                            if why.contains("in use") {
                                sleep(Duration::from_millis(100)).await;
                                continue;
                            }
                            c.totals.closed(&why);
                            if *mode.borrow() == Mode::Leave {
                                return;
                            }
                            sleep(Duration::from_millis(1000 + u64::from(s.port) % 500)).await;
                        }
                    }
                }
            });
        }
        // The last clients leave with their sockets.
        sleep(Duration::from_millis(500)).await;
    });
}

/// Publish on the bus, as the API would.
struct Bus {
    stream: TcpStream,
    n: u64,
}

impl Bus {
    async fn publish(&mut self, message: &str) {
        self.n += 1;
        let args = ["PUBLISH", "zekktris:gateway", message];
        let mut out = format!("*{}\r\n", args.len());
        for a in args {
            out += &format!("${}\r\n{a}\r\n", a.len());
        }
        self.stream.write_all(out.as_bytes()).await.expect("Redis");
        let mut answer = [0u8; 256];
        let _ = self.stream.try_read(&mut answer);
    }
}

fn main() {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};
    let limit = getrlimit(Resource::Nofile);
    let _ = setrlimit(Resource::Nofile, Rlimit { current: Some(limit.maximum.unwrap_or(60_000).min(60_000)), maximum: limit.maximum });
    let targets: Vec<SocketAddr> = setting("TARGETS").split(',').map(|t| t.parse().unwrap()).collect();
    let mut people = std::fs::read_to_string(setting("PEOPLE")).unwrap();
    people.shrink_to_fit();
    let people: Vec<(String, String)> =
        people.lines().filter_map(|l| l.split_once(' ')).map(|(u, s)| (u.to_owned(), s.trim().to_owned())).collect();
    let (guild, channel) = (setting("GUILD"), setting("CHANNEL"));
    let threads: usize = std::env::var("THREADS").ok().and_then(|t| t.parse().ok()).unwrap_or(3);
    let totals = Arc::new(Totals::default());
    let mut senders = Vec::new();
    let mut handles = Vec::new();
    for _ in 0..threads {
        let (tx, rx) = mpsc::unbounded_channel();
        let (targets, totals) = (targets.clone(), totals.clone());
        handles.push(std::thread::spawn(move || thread(rx, targets, totals)));
        senders.push(tx);
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async move {
        let stream = TcpStream::connect(setting("REDIS")).await.expect("Redis");
        let mut bus = Bus { stream, n: 0 };
        let mut modes: Vec<watch::Sender<Mode>> = Vec::new();
        for line in std::io::stdin().lock().lines() {
            let line = line.unwrap();
            let mut words = line.split_whitespace();
            let command = words.next().unwrap_or_default().to_owned();
            let numbers: Vec<u64> = words.filter_map(|w| w.parse().ok()).collect();
            let arg = |i: usize, or: u64| numbers.get(i).copied().unwrap_or(or);
            let began = Instant::now();
            totals.latency.lock().unwrap().clear();
            let (frames, bytes) = (totals.frames.load(Relaxed), totals.bytes.load(Relaxed));
            match command.as_str() {
                "connect" => {
                    let upto = (arg(0, 1) as usize).min(people.len());
                    let apart = Duration::from_secs_f64(1.0 / arg(1, 500) as f64);
                    for (i, (user, sign_in)) in people.iter().enumerate().take(upto).skip(modes.len()) {
                        let (tx, mode) = watch::channel(Mode::Go);
                        let at = began + apart * (i - modes.len().min(i)) as u32;
                        let person = Person { user: user.clone(), sign_in: sign_in.clone() };
                        let start = Start { person, port: 10_000 + 2 * i as u16, at, mode };
                        senders[i % threads].send(start).ok().unwrap();
                        modes.push(tx);
                    }
                    let until = began + Duration::from_secs(arg(2, 300));
                    while (totals.ready.load(Relaxed) as usize) < upto && Instant::now() < until {
                        sleep(Duration::from_millis(20)).await;
                    }
                }
                "quiet" => sleep(Duration::from_secs(arg(0, 10))).await,
                "say" => {
                    let mut tick = interval(Duration::from_secs_f64(1.0 / arg(0, 10) as f64));
                    let text = "x".repeat(700);
                    for i in 0..arg(0, 10) * arg(1, 10) {
                        tick.tick().await;
                        let message = format!(
                            r#"{{"i":"load","t":"MESSAGE_CREATE","d":{{"id":"{i}","channelId":"{channel}","sent":{},"content":"{text}"}},"a":{{"kind":"channel","channelId":"{channel}","guildId":"{guild}"}}}}"#,
                            now_us()
                        );
                        bus.publish(&message).await;
                    }
                    sleep(Duration::from_secs(1)).await;
                }
                "signal" => {
                    let message = format!(
                        r#"{{"i":"load","t":"_zk.internal.viewability_invalidate","d":{{"scope":"guild","guildId":"{guild}"}},"a":{{"kind":"guild","guildId":"{guild}"}}}}"#
                    );
                    bus.publish(&message).await;
                    sleep(Duration::from_secs(1)).await;
                }
                "await" => {
                    let all = || totals.ready.load(Relaxed) + totals.resumed.load(Relaxed);
                    while all() < arg(0, 1) && began.elapsed() < Duration::from_secs(arg(1, 120)) {
                        sleep(Duration::from_millis(20)).await;
                    }
                }
                "stall" => modes.iter().rev().take(arg(0, 1) as usize).for_each(|m| _ = m.send(Mode::Stall)),
                "drop" => {
                    let back = totals.resumed.load(Relaxed) + arg(0, 1);
                    modes.iter().take(arg(0, 1) as usize).for_each(|m| _ = m.send(Mode::Drop));
                    sleep(Duration::from_millis(200)).await;
                    modes.iter().take(arg(0, 1) as usize).for_each(|m| _ = m.send(Mode::Go));
                    while totals.resumed.load(Relaxed) < back && began.elapsed() < Duration::from_secs(60) {
                        sleep(Duration::from_millis(20)).await;
                    }
                }
                "leave" => {
                    modes.drain(..).for_each(|m| _ = m.send(Mode::Leave));
                    totals.ready.store(0, Relaxed);
                    sleep(Duration::from_millis(500)).await;
                }
                _ => panic!("no such command: {line}"),
            }
            let sign_in = percentiles(std::mem::take(&mut *totals.sign_in.lock().unwrap()));
            println!(
                r#"{{"did":"{line}","seconds":{:.2},"ready":{},"resumed":{},"startOver":{},"frames":{},"megabytes":{:.1},"outOfOrder":{},"signInMs":{sign_in},"arrivalMs":{},"closed":{:?},"kinds":{:?}}}"#,
                began.elapsed().as_secs_f64(),
                totals.ready.load(Relaxed),
                totals.resumed.load(Relaxed),
                totals.start_over.load(Relaxed),
                totals.frames.load(Relaxed) - frames,
                (totals.bytes.load(Relaxed) - bytes) as f64 / 1e6,
                totals.out_of_order.load(Relaxed),
                percentiles(totals.latency.lock().unwrap().clone()),
                totals.closed.lock().unwrap(),
                totals.kinds.lock().unwrap(),
            );
        }
    });
    drop(handles);
}
